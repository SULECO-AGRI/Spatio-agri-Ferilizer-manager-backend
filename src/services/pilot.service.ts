import prisma from "../config/prisma";
import {
  PilotQueryDTO,
  PilotListItemDTO,
  PilotProfileDetailDTO,
  PilotMissionQueryDTO,
  PilotMissionItemDTO,
  CompleteMissionDTO,
  PilotPayoutQueryDTO,
  PilotPayoutsResponseDTO,
  PilotReviewQueryDTO,
  PilotReviewItemDTO,
  RespondMissionDTO,
  RespondMissionResponseDTO,
} from "../types/pilot.types";
import { PaginatedResult } from "../types/common.types";
import { JwtPayload } from "../types/auth.types";
import { AppError } from "../utils/AppError";
import { logActivity } from "../utils/activityLogger";
import { parseNotesHelper } from "../utils/missionNotes";
import { SystemSettingService } from "./system-setting.service";
import { CostEstimationService } from "./cost-estimation.service";
import { getPaginationOffsets, buildPaginationMeta } from "../utils/pagination";
import { PilotStatus, MissionStatus, PayoutStatus, RequestStatus } from "../generated/prisma/enums";
import {
  CacheService,
  CacheKeyBuilder,
  CACHE_TTL,
  CacheInvalidator,
} from "../utils/cache";

export class PilotService {
  /**
   * CSO Security Check: Enforces strict RBAC and IDOR (Insecure Direct Object Reference) defense.
   * Admins have global operational access; Pilots are restricted strictly to their assigned ID.
   */
  public static validatePilotAccess(
    requestUser: JwtPayload | undefined,
    targetPilotId: number
  ): void {
    if (!requestUser) {
      throw AppError.unauthorized("Authentication required.");
    }

    const userRole = requestUser.role.toLowerCase();

    if (userRole === "admin") {
      return; // Admin possesses global operational clearance
    }

    if (userRole === "pilot") {
      if (requestUser.userId !== targetPilotId) {
        throw AppError.forbidden(
          "Access denied. You are only authorized to access your own pilot records."
        );
      }
      return;
    }

    throw AppError.forbidden("Access restricted to Admins or the target Pilot.");
  }

  /**
   * Helper: Ensure the target user exists and has a Pilot profile
   */
  public static async validatePilotExists(pilotId: number): Promise<void> {
    const pilot = await prisma.user.findFirst({
      where: {
        userId: pilotId,
        role: {
          name: "Pilot",
        },
      },
      select: { userId: true },
    });

    if (!pilot) {
      throw AppError.notFound(`Pilot with ID ${pilotId} does not exist.`);
    }
  }

  /**
   * 1. GET ALL PILOTS (Paginated, Filterable, Searchable)
   */
  public static async getAllPilots(
    query: PilotQueryDTO
  ): Promise<PaginatedResult<PilotListItemDTO>> {
    const cacheKey = CacheKeyBuilder.pilot.list(query);

    return CacheService.getOrSet(cacheKey, CACHE_TTL.PILOT.LIST_SECONDS, async () => {
      const { page, limit, skip } = getPaginationOffsets(query.page, query.limit);

      const { search, status, sortBy = "createdAt", sortOrder = "desc" } = query;

      const whereClause: any = {
        role: {
          name: { equals: "Pilot", mode: "insensitive" },
        },
      };

      const andConditions: any[] = [];

      if (status) {
        andConditions.push({
          pilotProfile: {
            status: status as PilotStatus,
          },
        });
      }

      if (search && search.trim() !== "") {
        const searchTerm = search.trim();
        andConditions.push({
          OR: [
            { firstName: { contains: searchTerm, mode: "insensitive" } },
            { lastName: { contains: searchTerm, mode: "insensitive" } },
            { email: { contains: searchTerm, mode: "insensitive" } },
            { mobile: { contains: searchTerm, mode: "insensitive" } },
            {
              pilotProfile: {
                licenceNumber: { contains: searchTerm, mode: "insensitive" },
              },
            },
          ],
        });
      }

      if (andConditions.length > 0) {
        whereClause.AND = andConditions;
      }

      let orderBy: any = { createdAt: sortOrder };
      if (sortBy === "name") {
        orderBy = { firstName: sortOrder };
      } else if (sortBy === "ratings") {
        orderBy = { pilotProfile: { ratings: sortOrder } };
      } else if (sortBy === "completedMissions") {
        orderBy = { pilotProfile: { completedMissions: sortOrder } };
      } else if (sortBy === "totalFlightHours") {
        orderBy = { pilotProfile: { totalFlightHours: sortOrder } };
      }

      const [total, pilots] = await Promise.all([
        prisma.user.count({ where: whereClause }),
        prisma.user.findMany({
          where: whereClause,
          skip,
          take: limit,
          orderBy,
          select: {
            userId: true,
            email: true,
            firstName: true,
            lastName: true,
            mobile: true,
            createdAt: true,
            updatedAt: true,
            pilotProfile: {
              select: {
                licenceNumber: true,
                serviceArea: true,
                status: true,
                ratings: true,
                completedMissions: true,
                totalFlightHours: true,
                missions: {
                  where: {
                    status: {
                      in: [MissionStatus.SCHEDULED, MissionStatus.IN_PROGRESS],
                    },
                  },
                  select: { missionId: true },
                },
              },
            },
          },
        }),
      ]);

      const items: PilotListItemDTO[] = pilots.map((pilot) => {
        const profile = pilot.pilotProfile;
        return {
          userId: pilot.userId,
          email: pilot.email,
          firstName: pilot.firstName,
          lastName: pilot.lastName,
          fullName: `${pilot.firstName} ${pilot.lastName}`.trim(),
          mobile: pilot.mobile,
          licenceNumber: profile?.licenceNumber ?? null,
          serviceArea: profile?.serviceArea ?? null,
          status: profile?.status || "INACTIVE",
          ratings: profile?.ratings !== null && profile?.ratings !== undefined ? Number(profile.ratings) : null,
          completedMissions: profile?.completedMissions !== null && profile?.completedMissions !== undefined ? Number(profile.completedMissions) : 0,
          totalFlightHours: profile?.totalFlightHours !== null && profile?.totalFlightHours !== undefined
            ? Number(profile.totalFlightHours)
            : 0,
          activeMissionsCount: profile?.missions ? profile.missions.length : 0,
          createdAt: pilot.createdAt,
          updatedAt: pilot.updatedAt,
        };
      });

      const pagination = buildPaginationMeta(total, page, limit);

      return { items, pagination };
    });
  }

  /**
   * 2. GET SINGLE PILOT PROFILE & PERFORMANCE METRICS
   */
  public static async getPilotById(
    pilotId: number,
    requestUser?: JwtPayload
  ): Promise<PilotProfileDetailDTO> {
    if (requestUser) {
      this.validatePilotAccess(requestUser, pilotId);
    }
    await this.validatePilotExists(pilotId);

    const cacheKey = CacheKeyBuilder.pilot.detail(pilotId);

    return CacheService.getOrSet(cacheKey, CACHE_TTL.PILOT.DETAIL_SECONDS, async () => {
      const user = await prisma.user.findUnique({
        where: { userId: pilotId },
        select: {
          userId: true,
          email: true,
          firstName: true,
          lastName: true,
          mobile: true,
          createdAt: true,
          updatedAt: true,
          role: {
            select: { name: true },
          },
          pilotProfile: {
            select: {
              licenceNumber: true,
              serviceArea: true,
              status: true,
              ratings: true,
              completedMissions: true,
              totalFlightHours: true,
              missions: {
                select: {
                  status: true,
                  payment: {
                    select: {
                      pilotEarnings: true,
                      paymentStatus: true,
                    },
                  },
                },
              },
              payouts: {
                where: { status: PayoutStatus.PENDING },
                select: { amount: true },
              },
              reviews: {
                select: { reviewId: true },
              },
            },
          },
        },
      });

      if (!user || !user.pilotProfile) {
        throw AppError.notFound(`Pilot profile for ID ${pilotId} not found.`);
      }

      const profile = user.pilotProfile;
      const missions = profile.missions || [];

      let scheduledMissions = 0;
      let inProgressMissions = 0;
      let failedMissions = 0;
      let totalEarnings = 0;

      for (const m of missions) {
        if (m.status === MissionStatus.SCHEDULED) scheduledMissions++;
        if (m.status === MissionStatus.IN_PROGRESS) inProgressMissions++;
        if (m.status === MissionStatus.FAILED) failedMissions++;

        if (m.payment && m.payment.paymentStatus === "COMPLETED") {
          totalEarnings += Number(m.payment.pilotEarnings || 0);
        }
      }

      const pendingPayouts = (profile.payouts || []).reduce(
        (sum, p) => sum + Number(p.amount || 0),
        0
      );

      return {
        userId: user.userId,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        fullName: `${user.firstName} ${user.lastName}`.trim(),
        mobile: user.mobile,
        licenceNumber: profile.licenceNumber ?? null,
        serviceArea: profile.serviceArea ?? null,
        status: profile.status,
        role: user.role.name,
        stats: {
          ratings: profile.ratings ? Number(profile.ratings) : null,
          completedMissions: profile.completedMissions,
          totalFlightHours: Number(profile.totalFlightHours || 0),
          scheduledMissions,
          inProgressMissions,
          failedMissions,
          totalEarnings: Number(totalEarnings.toFixed(2)),
          pendingPayouts: Number(pendingPayouts.toFixed(2)),
          totalReviews: (profile.reviews || []).length,
        },
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      };
    });
  }

  /**
   * 3. UPDATE PILOT AVAILABILITY / DUTY STATUS
   */
  public static async updatePilotStatus(
    pilotId: number,
    status: PilotStatus,
    requestUser?: JwtPayload
  ): Promise<{ userId: number; licenceNumber: string | null; status: string }> {
    if (requestUser) {
      this.validatePilotAccess(requestUser, pilotId);
      // Non-admin pilots cannot suspend their own account
      if (
        requestUser.role.toLowerCase() === "pilot" &&
        status === PilotStatus.SUSPENDED
      ) {
        throw AppError.forbidden("Only Administrators can set pilot status to SUSPENDED.");
      }
    }
    await this.validatePilotExists(pilotId);

    const updated = await prisma.pilotProfile.update({
      where: { userId: pilotId },
      data: { status },
      select: {
        userId: true,
        licenceNumber: true,
        status: true,
      },
    });

    logActivity({
      userId: requestUser?.userId || pilotId,
      action: "PILOT_STATUS_UPDATED",
      entityType: "PILOT_PROFILE",
      entityId: pilotId,
      details: `Pilot status updated to ${status}.`,
    });

    await CacheInvalidator.invalidatePilot(pilotId);

    return updated;
  }

  /**
   * 4. GET PILOT'S MISSION SCHEDULE & HISTORY
   */
  public static async getPilotMissions(
    pilotId: number,
    query: PilotMissionQueryDTO,
    requestUser?: JwtPayload
  ): Promise<PaginatedResult<PilotMissionItemDTO>> {
    if (requestUser) {
      this.validatePilotAccess(requestUser, pilotId);
    }
    await this.validatePilotExists(pilotId);

    const cacheKey = CacheKeyBuilder.pilot.missions(pilotId, query);

    return CacheService.getOrSet(cacheKey, CACHE_TTL.PILOT.MISSIONS_SECONDS, async () => {
      const { page, limit, skip } = getPaginationOffsets(query.page, query.limit);

      const whereClause: any = {
        pilotId,
      };

      if (query.status) {
        whereClause.status = query.status as MissionStatus;
      }

      if (query.startDate || query.endDate) {
        whereClause.serviceRequest = {
          preferredDate: {},
        };
        if (query.startDate) {
          whereClause.serviceRequest.preferredDate.gte = new Date(query.startDate);
        }
        if (query.endDate) {
          whereClause.serviceRequest.preferredDate.lte = new Date(query.endDate);
        }
      }

      const [total, missions] = await Promise.all([
        prisma.mission.count({ where: whereClause }),
        prisma.mission.findMany({
          where: whereClause,
          skip,
          take: limit,
          orderBy: { createdAt: "desc" },
          include: {
            serviceRequest: {
              include: {
                field: {
                  include: {
                    farmer: {
                      include: {
                        user: {
                          select: {
                            userId: true,
                            firstName: true,
                            lastName: true,
                            mobile: true,
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            payment: {
              select: {
                paymentId: true,
                totalAmount: true,
                pilotEarnings: true,
                paymentStatus: true,
                paymentMethod: true,
                payoutStatus: true,
              },
            },
            review: {
              select: {
                reviewId: true,
                rating: true,
                comment: true,
                createdAt: true,
              },
            },
          },
        }),
      ]);

      const items: PilotMissionItemDTO[] = missions.map((m) => {
        const sr = m.serviceRequest;
        const field = sr.field;
        const farmerUser = field.farmer.user;
        const parsedNotes = parseNotesHelper(m.pilotNotes);
        const flightDurationHours = parsedNotes.flightDurationHours
          ? Number(parsedNotes.flightDurationHours)
          : m.completedAt && m.startedAt
          ? Math.round(((m.completedAt.getTime() - m.startedAt.getTime()) / 3600000) * 10) / 10
          : (m.status === "COMPLETED" ? 1.0 : null);
        const areaSpread = m.areaSpread
          ? Number(m.areaSpread)
          : parsedNotes.areaSpread
          ? Number(parsedNotes.areaSpread)
          : null;

        return {
          missionId: m.missionId,
          requestId: sr.requestId,
          requestCode: sr.requestCode,
          serviceType: sr.serviceType,
          preferredDate: sr.preferredDate,
          priority: sr.priority,
          status: m.status,
          estimatedCost: Number(sr.estimatedCost),
          startedAt: m.startedAt,
          completedAt: m.completedAt,
          areaSpread,
          flightDurationHours,
          pilotNotes: m.pilotNotes,
          field: {
            id: field.id,
            fieldName: field.fieldName,
            cropType: field.cropType,
            area: Number(field.area),
            locationCoordinates: field.locationCoordinates,
            district: field.district,
            province: field.province,
            city: field.city,
            village: field.village,
          },
          farmer: {
            userId: farmerUser.userId,
            fullName: `${farmerUser.firstName} ${farmerUser.lastName}`.trim(),
            mobile: farmerUser.mobile,
            address: field.farmer.address,
          },
                    payment: (() => {
            const dynamicSettings = SystemSettingService.getCachedSettingsSync();
            const pilotCommissionPct = dynamicSettings.pilotCommissionPercentage || 70;
            const totalAmount = m.payment ? Number(m.payment.totalAmount) : Number(sr.estimatedCost);
            const pilotEarnings = m.payment
              ? Number(m.payment.pilotEarnings)
              : Math.round(totalAmount * (pilotCommissionPct / 100) * 100) / 100;
            const companyCommission = m.payment
              ? Number((m.payment as any).companyCommission || (totalAmount - pilotEarnings))
              : Math.round((totalAmount - pilotEarnings) * 100) / 100;
            return {
              paymentId: m.payment ? m.payment.paymentId : 0,
              totalAmount,
              pilotEarnings,
              companyCommission,
              pilotCommissionPercentage: pilotCommissionPct,
              paymentStatus: m.payment ? m.payment.paymentStatus : "PENDING",
              paymentMethod: m.payment ? m.payment.paymentMethod : "CARD_GATEWAY",
              payoutStatus: m.payment ? m.payment.payoutStatus : "UNSETTLED",
            };
          })(),
          costBreakdown: (() => {
            const dynamicSettings = SystemSettingService.getCachedSettingsSync();
            const pilotCommissionPct = dynamicSettings.pilotCommissionPercentage || 70;
            const costEst = CostEstimationService.calculateEstimatedCost({
              area: Number(field.area),
              cropType: field.cropType,
              serviceType: sr.serviceType,
              priority: sr.priority as any,
            });
            const totalAmount = m.payment ? Number(m.payment.totalAmount) : Number(sr.estimatedCost);
            const pilotEarnings = m.payment
              ? Number(m.payment.pilotEarnings)
              : Math.round(totalAmount * (pilotCommissionPct / 100) * 100) / 100;
            const companyCommission = m.payment
              ? Number((m.payment as any).companyCommission || (totalAmount - pilotEarnings))
              : Math.round((totalAmount - pilotEarnings) * 100) / 100;
            return {
              ...costEst,
              totalEstimatedCost: totalAmount,
              pilotCommissionPercentage: pilotCommissionPct,
              pilotEarnings,
              companyCommission,
            };
          })(),
          pilotCommissionPercentage: SystemSettingService.getCachedSettingsSync().pilotCommissionPercentage || 70,
          review: m.review
            ? {
                reviewId: m.review.reviewId,
                rating: m.review.rating,
                comment: m.review.comment,
                createdAt: m.review.createdAt,
              }
            : null,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
        };
      });

      const pagination = buildPaginationMeta(total, page, limit);

      return { items, pagination };
    });
  }

  /**
   * 4b. GET SINGLE MISSION DETAILS FOR PILOT
   */
  public static async getPilotMissionById(
    pilotId: number,
    missionId: number,
    requestUser?: JwtPayload
  ): Promise<PilotMissionItemDTO> {
    if (requestUser) {
      this.validatePilotAccess(requestUser, pilotId);
    }
    await this.validatePilotExists(pilotId);

    const mission = await prisma.mission.findFirst({
      where: {
        missionId,
        pilotId,
      },
      include: {
        serviceRequest: {
          include: {
            field: {
              include: {
                farmer: {
                  include: {
                    user: {
                      select: {
                        userId: true,
                        firstName: true,
                        lastName: true,
                        mobile: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        payment: {
          select: {
            paymentId: true,
            totalAmount: true,
            pilotEarnings: true,
            paymentStatus: true,
            paymentMethod: true,
            payoutStatus: true,
          },
        },
        review: {
          select: {
            reviewId: true,
            rating: true,
            comment: true,
            createdAt: true,
          },
        },
      },
    });

    if (!mission) {
      throw AppError.notFound(`Mission with ID ${missionId} not found for pilot ${pilotId}.`);
    }

    const sr = mission.serviceRequest;
    const field = sr.field;
    const farmerUser = field.farmer.user;
    const parsedNotes = parseNotesHelper(mission.pilotNotes);
    const flightDurationHours = parsedNotes.flightDurationHours
      ? Number(parsedNotes.flightDurationHours)
      : mission.completedAt && mission.startedAt
      ? Math.round(((mission.completedAt.getTime() - mission.startedAt.getTime()) / 3600000) * 10) / 10
      : (mission.status === "COMPLETED" ? 1.0 : null);
    const areaSpread = mission.areaSpread
      ? Number(mission.areaSpread)
      : parsedNotes.areaSpread
      ? Number(parsedNotes.areaSpread)
      : null;

    return {
      missionId: mission.missionId,
      requestId: sr.requestId,
      requestCode: sr.requestCode,
      serviceType: sr.serviceType,
      preferredDate: sr.preferredDate,
      priority: sr.priority,
      status: mission.status,
      estimatedCost: Number(sr.estimatedCost),
      startedAt: mission.startedAt,
      completedAt: mission.completedAt,
      areaSpread,
      flightDurationHours,
      pilotNotes: mission.pilotNotes,
      field: {
        id: field.id,
        fieldName: field.fieldName,
        cropType: field.cropType,
        area: Number(field.area),
        locationCoordinates: field.locationCoordinates,
        district: field.district,
        province: field.province,
        city: field.city,
        village: field.village,
      },
      farmer: {
        userId: farmerUser.userId,
        fullName: `${farmerUser.firstName} ${farmerUser.lastName}`.trim(),
        mobile: farmerUser.mobile,
        address: field.farmer.address,
      },
            payment: (() => {
        const dynamicSettings = SystemSettingService.getCachedSettingsSync();
        const pilotCommissionPct = dynamicSettings.pilotCommissionPercentage || 70;
        const totalAmount = mission.payment ? Number(mission.payment.totalAmount) : Number(sr.estimatedCost);
        const pilotEarnings = mission.payment
          ? Number(mission.payment.pilotEarnings)
          : Math.round(totalAmount * (pilotCommissionPct / 100) * 100) / 100;
        const companyCommission = mission.payment
          ? Number((mission.payment as any).companyCommission || (totalAmount - pilotEarnings))
          : Math.round((totalAmount - pilotEarnings) * 100) / 100;
        return {
          paymentId: mission.payment ? mission.payment.paymentId : 0,
          totalAmount,
          pilotEarnings,
          companyCommission,
          pilotCommissionPercentage: pilotCommissionPct,
          paymentStatus: mission.payment ? mission.payment.paymentStatus : "PENDING",
          paymentMethod: mission.payment ? mission.payment.paymentMethod : "CARD_GATEWAY",
          payoutStatus: mission.payment ? mission.payment.payoutStatus : "UNSETTLED",
        };
      })(),
      costBreakdown: (() => {
        const dynamicSettings = SystemSettingService.getCachedSettingsSync();
        const pilotCommissionPct = dynamicSettings.pilotCommissionPercentage || 70;
        const costEst = CostEstimationService.calculateEstimatedCost({
          area: Number(field.area),
          cropType: field.cropType,
          serviceType: sr.serviceType,
          priority: sr.priority as any,
        });
        const totalAmount = mission.payment ? Number(mission.payment.totalAmount) : Number(sr.estimatedCost);
        const pilotEarnings = mission.payment
          ? Number(mission.payment.pilotEarnings)
          : Math.round(totalAmount * (pilotCommissionPct / 100) * 100) / 100;
        const companyCommission = mission.payment
          ? Number((mission.payment as any).companyCommission || (totalAmount - pilotEarnings))
          : Math.round((totalAmount - pilotEarnings) * 100) / 100;
        return {
          ...costEst,
          totalEstimatedCost: totalAmount,
          pilotCommissionPercentage: pilotCommissionPct,
          pilotEarnings,
          companyCommission,
        };
      })(),
      pilotCommissionPercentage: SystemSettingService.getCachedSettingsSync().pilotCommissionPercentage || 70,
      review: mission.review
        ? {
            reviewId: mission.review.reviewId,
            rating: mission.review.rating,
            comment: mission.review.comment,
            createdAt: mission.review.createdAt,
          }
        : null,
      createdAt: mission.createdAt,
      updatedAt: mission.updatedAt,
    };
  }

  /**
   * 5. START MISSION (Transition from SCHEDULED to IN_PROGRESS)
   */
  public static async startMission(
    pilotId: number,
    missionId: number,
    body?: any,
    requestUser?: JwtPayload
  ): Promise<{ missionId: number; status: string; startedAt?: Date; startRequested?: boolean }> {
    if (requestUser) {
      this.validatePilotAccess(requestUser, pilotId);
    }
    await this.validatePilotExists(pilotId);

    const mission = await prisma.mission.findUnique({
      where: { missionId },
      include: { serviceRequest: true },
    });

    if (!mission) {
      throw AppError.notFound(`Mission with ID ${missionId} not found.`);
    }

    if (mission.pilotId !== pilotId) {
      throw AppError.forbidden(`Mission ${missionId} is not assigned to pilot ${pilotId}.`);
    }

    // Pilot requests start confirmation from farmer
    if (body?.action === "REQUEST_START" || body?.status === "START_REQUESTED") {
      const currentNotes = parseNotesHelper(mission.pilotNotes);
      currentNotes.dispatchStatus = "START_REQUESTED";
      currentNotes.startRequested = true;
      currentNotes.startRequestedAt = new Date().toISOString();

      const updatedMission = await prisma.mission.update({
        where: { missionId },
        data: {
          pilotNotes: JSON.stringify(currentNotes),
        },
      });

      logActivity({
        userId: pilotId,
        action: "MISSION_START_REQUESTED",
        entityType: "MISSION",
        entityId: missionId,
        details: `Pilot requested start confirmation from farmer for mission ${missionId}.`,
      });

      await CacheInvalidator.invalidatePilot(pilotId);
      await CacheInvalidator.invalidateServiceRequest(mission.requestId);
      await CacheInvalidator.invalidateFarmer();
      await CacheInvalidator.invalidateAdminAnalytics();

      return {
        missionId: updatedMission.missionId,
        status: "START_REQUESTED",
        startRequested: true,
      };
    }

    if (mission.status !== MissionStatus.SCHEDULED) {
      throw AppError.badRequest(
        `Cannot start mission. Current status is '${mission.status}'. Only SCHEDULED missions can be started.`
      );
    }

    const startedAt = new Date();

    // Atomic multi-table state transition
    const result = await prisma.$transaction(async (tx) => {
      const updatedMission = await tx.mission.update({
        where: { missionId },
        data: {
          status: MissionStatus.IN_PROGRESS,
          startedAt,
        },
      });

      await tx.serviceRequest.update({
        where: { requestId: mission.requestId },
        data: {
          status: "IN_PROGRESS",
        },
      });

      await tx.pilotProfile.update({
        where: { userId: pilotId },
        data: {
          status: PilotStatus.ON_MISSION,
        },
      });

      return updatedMission;
    });

    logActivity({
      userId: requestUser?.userId || pilotId,
      action: "MISSION_STARTED",
      entityType: "MISSION",
      entityId: missionId,
      details: `Mission #${missionId} started for request ${mission.serviceRequest.requestCode}.`,
    });

    await CacheInvalidator.invalidatePilot(pilotId);
    await CacheInvalidator.invalidateServiceRequest(mission.requestId);

    return {
      missionId: result.missionId,
      status: result.status,
      startedAt,
    };
  }

  /**
   * 6. COMPLETE MISSION (Atomic completion, flight hours & metrics calculation)
   */
  public static async completeMission(
    pilotId: number,
    missionId: number,
    dto: CompleteMissionDTO,
    requestUser?: JwtPayload
  ): Promise<{
    missionId: number;
    status: string;
    completedAt: Date;
    areaSpread: number;
    totalFlightHours: number;
  }> {
    if (requestUser) {
      this.validatePilotAccess(requestUser, pilotId);
    }
    await this.validatePilotExists(pilotId);

    const mission = await prisma.mission.findUnique({
      where: { missionId },
      include: { serviceRequest: true },
    });

    if (!mission) {
      throw AppError.notFound(`Mission with ID ${missionId} not found.`);
    }

    if (mission.pilotId !== pilotId) {
      throw AppError.forbidden(`Mission ${missionId} is not assigned to pilot ${pilotId}.`);
    }

    if (
      mission.status !== MissionStatus.IN_PROGRESS &&
      mission.status !== MissionStatus.SCHEDULED
    ) {
      throw AppError.badRequest(
        `Cannot complete mission. Current status is '${mission.status}'.`
      );
    }

    // Pilot requests completion confirmation from farmer
    const isPilotRole = requestUser?.role?.toLowerCase() === "pilot";
    const isReqComplete = (dto as any)?.action === "REQUEST_COMPLETE" || (dto as any)?.status === "COMPLETE_REQUESTED";
    if (isPilotRole || isReqComplete) {
      const currentNotes = parseNotesHelper(mission.pilotNotes);
      currentNotes.dispatchStatus = "COMPLETE_REQUESTED";
      currentNotes.completeRequested = true;
      currentNotes.flightDurationHours = dto.flightDurationHours;
      currentNotes.areaSpread = dto.areaSpread;
      currentNotes.pilotNotes = dto.pilotNotes || "";
      currentNotes.completeRequestedAt = new Date().toISOString();

      const updatedMission = await prisma.mission.update({
        where: { missionId },
        data: {
          areaSpread: dto.areaSpread,
          pilotNotes: JSON.stringify(currentNotes),
        },
      });

      logActivity({
        userId: pilotId,
        action: "MISSION_COMPLETE_REQUESTED",
        entityType: "MISSION",
        entityId: missionId,
        details: `Pilot submitted completion for mission #${missionId}. Waiting for farmer confirmation.`,
      });

      await CacheInvalidator.invalidatePilot(pilotId);
      await CacheInvalidator.invalidateServiceRequest(mission.requestId);
      await CacheInvalidator.invalidateFarmer();
      await CacheInvalidator.invalidateAdminAnalytics();

      return {
        missionId: updatedMission.missionId,
        status: "COMPLETE_REQUESTED",
        completeRequested: true,
        completedAt: new Date(),
        areaSpread: Number(dto.areaSpread),
        totalFlightHours: Number(dto.flightDurationHours),
      } as any;
    }

    const completedAt = new Date();

    // Atomic transaction: Complete mission, update pilot flight hours, increment missions, reset status to ACTIVE
    const result = await prisma.$transaction(async (tx) => {
      const updatedMission = await tx.mission.update({
        where: { missionId },
        data: {
          status: MissionStatus.COMPLETED,
          completedAt,
          areaSpread: dto.areaSpread,
          pilotNotes: dto.pilotNotes || null,
        },
      });

      await tx.serviceRequest.update({
        where: { requestId: mission.requestId },
        data: {
          status: "COMPLETED",
        },
      });

      const updatedPilot = await tx.pilotProfile.update({
        where: { userId: pilotId },
        data: {
          status: PilotStatus.ACTIVE,
          completedMissions: {
            increment: 1,
          },
          totalFlightHours: {
            increment: dto.flightDurationHours,
          },
        },
        select: {
          totalFlightHours: true,
        },
      });

      return {
        updatedMission,
        updatedPilot,
      };
    });

    logActivity({
      userId: requestUser?.userId || pilotId,
      action: "MISSION_COMPLETED",
      entityType: "MISSION",
      entityId: missionId,
      details: `Mission #${missionId} completed for ${mission.serviceRequest.requestCode} with ${dto.areaSpread} acres spread.`,
    });

    await CacheInvalidator.invalidatePilot(pilotId);
    await CacheInvalidator.invalidateServiceRequest(mission.requestId);

    return {
      missionId: result.updatedMission.missionId,
      status: result.updatedMission.status,
      completedAt,
      areaSpread: dto.areaSpread,
      totalFlightHours: Number(result.updatedPilot.totalFlightHours),
    };
  }

  /**
   * 7. GET PILOT'S FINANCIAL PAYOUTS
   */
  public static async getPilotPayouts(
    pilotId: number,
    query: PilotPayoutQueryDTO,
    requestUser?: JwtPayload
  ): Promise<PilotPayoutsResponseDTO> {
    if (requestUser) {
      this.validatePilotAccess(requestUser, pilotId);
    }
    await this.validatePilotExists(pilotId);

    const cacheKey = CacheKeyBuilder.pilot.payouts(pilotId, query);

    return CacheService.getOrSet(cacheKey, CACHE_TTL.PILOT.PAYOUTS_SECONDS, async () => {
      const { page, limit, skip } = getPaginationOffsets(query.page, query.limit);

      const whereClause: any = { pilotId };
      if (query.status) {
        whereClause.status = query.status as PayoutStatus;
      }

      const [totalPayouts, payouts, payoutGroups, missionPayments, completedFlightsCount] = await Promise.all([
        prisma.payout.count({ where: whereClause }),
        prisma.payout.findMany({
          where: whereClause,
          skip,
          take: limit,
          orderBy: { createdAt: "desc" },
        }),
        prisma.payout.groupBy({
          by: ["status"],
          where: { pilotId },
          _sum: { amount: true },
        }),
        prisma.payment.findMany({
          where: {
            mission: {
              pilotId,
            },
          },
          include: {
            mission: {
              include: {
                serviceRequest: {
                  select: {
                    requestCode: true,
                  },
                },
              },
            },
          },
          orderBy: { createdAt: "desc" },
        }),
        prisma.mission.count({
          where: {
            pilotId,
            status: MissionStatus.COMPLETED,
          },
        }),
      ]);

      let totalSettled = 0;
      let totalPending = 0;
      let totalProcessing = 0;

      for (const g of payoutGroups) {
        const amt = Number(g._sum.amount || 0);
        if (g.status === PayoutStatus.SETTLED) totalSettled += amt;
        if (g.status === PayoutStatus.PENDING) totalPending += amt;
        if (g.status === PayoutStatus.PROCESSING) totalProcessing += amt;
      }

      // Add mission payments to pending and settled totals
      for (const mp of missionPayments) {
        const earnings = Number(mp.pilotEarnings || 0);
        if (mp.payoutStatus === "SETTLED") {
          if (!mp.payoutId) {
            totalSettled += earnings;
          }
        } else {
          totalPending += earnings;
        }
      }

      // Format formal bank payouts
      let items: any[] = payouts.map((p) => ({
        payoutId: p.payoutId,
        pilotId: p.pilotId,
        periodStart: p.periodStart,
        periodEnd: p.periodEnd,
        amount: Number(p.amount),
        bankName: p.bankName,
        bankAccountNo: p.bankAccountNo,
        transactionRef: p.transactionRef,
        status: p.status,
        settledAt: p.settledAt,
        createdAt: p.createdAt,
      }));

      // Include unbundled mission payments in disbursement ledger
      const unbundledPayments = missionPayments.filter((p) => !p.payoutId);
      if (unbundledPayments.length > 0) {
        const paymentItems = unbundledPayments.map((p) => ({
          payoutId: p.paymentId,
          pilotId,
          periodStart: p.createdAt,
          periodEnd: p.createdAt,
          amount: Number(p.pilotEarnings),
          bankName: "Direct Agri Escrow",
          bankAccountNo: "N/A",
          transactionRef: p.mission?.serviceRequest?.requestCode || `PAYMENT-#${p.paymentId}`,
          status: p.payoutStatus === "SETTLED" ? "SETTLED" : "PENDING",
          settledAt: p.paidAt || null,
          createdAt: p.createdAt,
          requestCode: p.mission?.serviceRequest?.requestCode || `PAYMENT-#${p.paymentId}`,
          missionId: p.missionId,
          totalFarmerPayment: Number(p.totalAmount),
        }));

        const existingIds = new Set(items.map((i) => i.payoutId));
        for (const pi of paymentItems) {
          if (!existingIds.has(pi.payoutId)) {
            items.push(pi);
          }
        }
        items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      }

      const totalCount = Math.max(totalPayouts, items.length);
      const pagination = buildPaginationMeta(totalCount, page, limit);

      return {
        payouts: items.slice(skip, skip + limit),
        summary: {
          totalSettled: Number(totalSettled.toFixed(2)),
          totalPending: Number(totalPending.toFixed(2)),
          totalProcessing: Number(totalProcessing.toFixed(2)),
          completedFlights: completedFlightsCount,
        },
        pagination,
      };
    });
  }

  /**
   * 8. GET PILOT'S REVIEWS & RATINGS
   */
  public static async getPilotReviews(
    pilotId: number,
    query: PilotReviewQueryDTO,
    requestUser?: JwtPayload
  ): Promise<PaginatedResult<PilotReviewItemDTO>> {
    if (requestUser) {
      this.validatePilotAccess(requestUser, pilotId);
    }
    await this.validatePilotExists(pilotId);

    const cacheKey = CacheKeyBuilder.pilot.reviews(pilotId, query);

    return CacheService.getOrSet(cacheKey, CACHE_TTL.PILOT.REVIEWS_SECONDS, async () => {
      const { page, limit, skip } = getPaginationOffsets(query.page, query.limit);

      const whereClause: any = { pilotId };
      if (query.minRating !== undefined || query.maxRating !== undefined) {
        whereClause.rating = {};
        if (query.minRating !== undefined) whereClause.rating.gte = query.minRating;
        if (query.maxRating !== undefined) whereClause.rating.lte = query.maxRating;
      }

      const [total, reviews] = await Promise.all([
        prisma.review.count({ where: whereClause }),
        prisma.review.findMany({
          where: whereClause,
          skip,
          take: limit,
          orderBy: { createdAt: "desc" },
          include: {
            farmer: {
              include: {
                user: {
                  select: {
                    userId: true,
                    firstName: true,
                    lastName: true,
                  },
                },
              },
            },
            mission: {
              include: {
                serviceRequest: {
                  select: {
                    requestCode: true,
                  },
                },
              },
            },
          },
        }),
      ]);

      const items: PilotReviewItemDTO[] = reviews.map((r) => ({
        reviewId: r.reviewId,
        missionId: r.missionId,
        rating: r.rating,
        comment: r.comment,
        createdAt: r.createdAt,
        farmer: {
          userId: r.farmer.user.userId,
          fullName: `${r.farmer.user.firstName} ${r.farmer.user.lastName}`.trim(),
        },
        mission: {
          requestCode: r.mission.serviceRequest.requestCode,
          completedAt: r.mission.completedAt,
        },
      }));

      const pagination = buildPaginationMeta(total, page, limit);

      return { items, pagination };
    });
  }

  /**
   * 9. PILOT RESPONSE FLOW (Accept or Reject Assigned Mission)
   * Enforces IDOR security (Pilot must be assigned to this mission), performs atomic state transition,
   * resets request to PENDING upon REJECT so admins can reassign, and records an activity audit trail.
   */
  public static async respondToMission(
    missionId: number,
    dto: RespondMissionDTO,
    requestUser?: JwtPayload
  ): Promise<RespondMissionResponseDTO> {
    if (!requestUser) {
      throw AppError.unauthorized("Authentication required.");
    }

    // 1. Fetch mission with service request
    const mission = await prisma.mission.findUnique({
      where: { missionId },
      include: {
        serviceRequest: true,
        pilot: {
          include: {
            user: {
              select: {
                userId: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
          },
        },
      },
    });

    if (!mission) {
      throw AppError.notFound(`Mission with ID ${missionId} not found.`);
    }

    const userRole = requestUser.role.toLowerCase();

    // 2. IDOR Security Guard: Verify caller is the assigned pilot (or Admin)
    if (userRole === "pilot" && mission.pilotId !== requestUser.userId) {
      throw AppError.forbidden(
        "Access denied. You can only accept or reject missions specifically assigned to your pilot profile."
      );
    }

    // 3. Verify mission is in respondable state (SCHEDULED)
    if (mission.status !== MissionStatus.SCHEDULED) {
      throw AppError.badRequest(
        `Cannot respond to mission. Current mission status is '${mission.status}'. Only SCHEDULED missions can be accepted or rejected.`
      );
    }

    const respondedAt = new Date();

    if (dto.action === "ACCEPT") {
      // Pilot accepts the mission assignment: Record structured acceptance metadata in database
      const existingNotes = parseNotesHelper(mission.pilotNotes);
      const updatedNotes = JSON.stringify({
        ...existingNotes,
        pilotResponse: "ACCEPTED",
        status: "ACCEPTED",
        acceptedAt: respondedAt.toISOString(),
        pilotId: mission.pilotId,
        pilotName: mission.pilot?.user
          ? `${mission.pilot.user.firstName} ${mission.pilot.user.lastName}`.trim()
          : undefined,
      });

      await prisma.$transaction(async (tx) => {
        await tx.mission.update({
          where: { missionId },
          data: {
            status: MissionStatus.SCHEDULED,
            pilotNotes: updatedNotes,
          },
        });

        await tx.serviceRequest.update({
          where: { requestId: mission.requestId },
          data: {
            status: RequestStatus.ASSIGNED,
          },
        });
      });

      logActivity({
        userId: requestUser.userId,
        action: "MISSION_ACCEPTED",
        entityType: "MISSION",
        entityId: missionId,
        details: `Pilot ${requestUser.email} ACCEPTED mission #${missionId} for request ${mission.serviceRequest.requestCode}.`,
      });

      if (mission.pilotId) {
        await CacheInvalidator.invalidatePilot(mission.pilotId);
      }
      await CacheInvalidator.invalidateServiceRequest(mission.requestId);

      return {
        missionId,
        requestId: mission.requestId,
        action: "ACCEPT",
        missionStatus: "ACCEPTED",
        requestStatus: RequestStatus.ASSIGNED,
        message: "Mission assignment accepted successfully. Proceed to scheduled flight execution.",
        respondedAt,
      };
    } else {
      // Pilot rejects the mission assignment: Reset service request to PENDING so dispatchers can reassign
      const rejectionNote = dto.rejectionReason
        ? `Pilot Rejected: ${dto.rejectionReason}`
        : "Rejected by assigned pilot without additional notes.";

      await prisma.$transaction(async (tx) => {
        await tx.mission.update({
          where: { missionId },
          data: {
            status: MissionStatus.FAILED,
            pilotNotes: rejectionNote,
          },
        });

        await tx.serviceRequest.update({
          where: { requestId: mission.requestId },
          data: {
            status: RequestStatus.PENDING,
          },
        });
      });

      logActivity({
        userId: requestUser.userId,
        action: "MISSION_REJECTED",
        entityType: "MISSION",
        entityId: missionId,
        details: `Pilot ${requestUser.email} REJECTED mission #${missionId} for request ${mission.serviceRequest.requestCode}. Reason: ${dto.rejectionReason || "None provided"}. Request status reset to PENDING.`,
      });

      if (mission.pilotId) {
        await CacheInvalidator.invalidatePilot(mission.pilotId);
      }
      await CacheInvalidator.invalidateServiceRequest(mission.requestId);

      return {
        missionId,
        requestId: mission.requestId,
        action: "REJECT",
        missionStatus: MissionStatus.FAILED,
        requestStatus: RequestStatus.PENDING,
        message: "Mission assignment rejected. Service request has been returned to PENDING status for reassignment.",
        respondedAt,
      };
    }
  }

  /**
   * 10. DELETE PILOT
   * Access: Admin (for any pilot) or Pilot (for their own account only)
   * Safeguard: Check if pilot has status ON_MISSION or active assigned missions (SCHEDULED, IN_PROGRESS).
   * Atomically disassociates/cleans historical records, payouts, reviews, profile, and user account.
   */
  public static async deletePilot(
    pilotId: number,
    requestUser?: JwtPayload
  ): Promise<{ userId: number; email: string; name: string }> {
    this.validatePilotAccess(requestUser, pilotId);

    const pilot = await prisma.user.findFirst({
      where: {
        userId: pilotId,
        role: {
          name: "Pilot",
        },
      },
      include: {
        pilotProfile: {
          include: {
            missions: true,
          },
        },
      },
    });

    if (!pilot) {
      throw AppError.notFound(`Pilot with ID ${pilotId} not found.`);
    }

    if (pilot.pilotProfile?.status === PilotStatus.ON_MISSION) {
      throw AppError.conflict(
        "Cannot delete pilot while actively on duty / on a mission."
      );
    }

    const assignedMissions = pilot.pilotProfile?.missions || [];
    const hasActiveMissions = assignedMissions.some(
      (m) =>
        m.status === MissionStatus.SCHEDULED ||
        m.status === MissionStatus.IN_PROGRESS
    );

    if (hasActiveMissions) {
      throw AppError.conflict(
        "Cannot delete pilot with active assigned missions. Reassign or cancel missions first."
      );
    }

    await prisma.$transaction(async (tx) => {
      // 1. Delete reviews referencing this pilot
      await tx.review.deleteMany({
        where: { pilotId },
      });

      // 2. Unlink payments from pilot's payouts
      const payouts = await tx.payout.findMany({
        where: { pilotId },
        select: { payoutId: true },
      });
      const payoutIds = payouts.map((p) => p.payoutId);

      if (payoutIds.length > 0) {
        await tx.payment.updateMany({
          where: { payoutId: { in: payoutIds } },
          data: { payoutId: null, payoutStatus: "UNSETTLED" },
        });

        // Delete payouts
        await tx.payout.deleteMany({
          where: { payoutId: { in: payoutIds } },
        });
      }

      // 3. Disassociate pilot from historical missions (completed, failed) so mission logs remain intact
      await tx.mission.updateMany({
        where: { pilotId },
        data: { pilotId: null },
      });

      // 4. Delete pilot profile
      await tx.pilotProfile.deleteMany({
        where: { userId: pilotId },
      });

      // 5. Delete user
      await tx.user.delete({
        where: { userId: pilotId },
      });
    });

    logActivity({
      userId: requestUser?.userId,
      action: "PILOT_DELETED",
      entityType: "PILOT",
      entityId: pilotId,
      details: `Pilot #${pilotId} (${pilot.email}) and associated credentials/profiles were deleted.`,
    });

    await CacheInvalidator.invalidatePilot(pilotId);

    return {
      userId: pilot.userId,
      email: pilot.email,
      name: `${pilot.firstName} ${pilot.lastName}`.trim(),
    };
  }
}
