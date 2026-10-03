export interface MediaFile { name: string; mime: string; data: Uint8Array; }
export interface MediaStore { save(pageId: string, file: MediaFile): Promise<{ path: string }>; }
