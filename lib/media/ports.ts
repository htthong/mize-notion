export interface MediaFile { name: string; mime: string; data: Uint8Array; }
export interface MediaStore { save(pageId: string, file: MediaFile): Promise<{ path: string }>; }

export interface UnusedAssetItem {
  pageId: string;
  pageTitle: string;
  folder: string;
  fileName: string;
  sizeBytes: number;
}

export interface MediaMaintenance {
  scanUnused(): Promise<UnusedAssetItem[]>;
  deleteUnused(items: { pageId: string; fileName: string }[]): Promise<{ deletedCount: number; freedBytes: number }>;
}
