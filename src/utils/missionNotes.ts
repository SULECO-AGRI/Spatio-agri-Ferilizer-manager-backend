export interface VraMapData {
  status: "NOT_REQUESTED" | "REQUESTED" | "UPLOADED";
  requestedAt?: string;
  uploadedAt?: string;
  uploadedBy?: number | null;
  fileName?: string;
  fileUrl?: string;
  fileSize?: number;
  deliveryType?: "FILE" | "LINK";
  adminNotes?: string;
  pilotNote?: string;
}

export function parseNotesHelper(pilotNotes: string | null | undefined): {
  rawNotes?: string;
  startStatus?: string;
  vra?: VraMapData;
  [key: string]: any;
} {
  if (!pilotNotes) return {};
  try {
    const parsed = JSON.parse(pilotNotes);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed;
    }
  } catch (_) {
    return { rawNotes: pilotNotes, startStatus: pilotNotes };
  }
  return { rawNotes: pilotNotes };
}
