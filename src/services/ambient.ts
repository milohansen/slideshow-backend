export type AmbientClient = {
  readonly client_id: string;
  readonly client_secret: string;
};

export type AmbientConfig = AmbientClient & {
  readonly refresh_token: string;
  readonly deviceId: string;
};

export type FrameConfig = { readonly password: string } & (
  | { readonly source: "library" }
  | ({ readonly source: "ambient" } & AmbientConfig)
);

export type Photo = {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly load: () => Promise<Uint8Array>;
};

export const ambientUrl = "https://photosambient.googleapis.com/v1";
export const tokenUrl = "https://oauth2.googleapis.com/token";

export async function googleJson(url: string, options: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    const { error } = response.headers.get("content-type")?.includes("application/json")
      ? await response.json() : {};
    const reason = error?.details?.[0]?.reason ?? error?.status ?? response.statusText;
    const message = url.startsWith(`${ambientUrl}/devices?`) && error?.message ? `: ${error.message}` : "";
    throw new Error(`Google ${new URL(url).pathname} returned HTTP ${response.status} ${reason}${message}`);
  }
  return response.json();
}

function parsePhoto(item: unknown): Photo | null {
  if (!item || typeof item !== "object" || !("mediaFile" in item) || !("id" in item)) {
    throw new Error("Invalid Ambient media item");
  }
  const { id, mediaFile } = item;
  if (!mediaFile || typeof mediaFile !== "object" || !("mimeType" in mediaFile)
    || typeof mediaFile.mimeType !== "string" || !mediaFile.mimeType.startsWith("image/")) {
    return null;
  }
  if (typeof id !== "string" || !id || !("baseUrl" in mediaFile) || typeof mediaFile.baseUrl !== "string"
    || !mediaFile.baseUrl.startsWith("https://") || !("mediaFileMetadata" in mediaFile)) {
    throw new Error("Missing Ambient image fields");
  }
  const size = mediaFile.mediaFileMetadata;
  if (!size || typeof size !== "object" || !("width" in size) || !("height" in size)
    || typeof size.width !== "number" || typeof size.height !== "number" || size.width <= 0 || size.height <= 0) {
    throw new Error("Missing Ambient image dimensions");
  }
  const { baseUrl } = mediaFile;
  return {
    id,
    width: size.width,
    height: size.height,
    load: async (): Promise<Uint8Array> => {
      const response = await fetch(`${baseUrl}=w960-h1600`, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error(`Ambient photo download returned HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

export async function ambientPhotos(config: AmbientConfig): Promise<Photo[]> {
  const { client_id, client_secret, refresh_token, deviceId } = config;
  const token = await googleJson(tokenUrl, {
    method: "POST",
    body: new URLSearchParams({ client_id, client_secret, refresh_token, grant_type: "refresh_token" }),
  });
  if (typeof token.access_token !== "string" || !token.access_token) {
    throw new Error("Google did not issue an Ambient access token");
  }

  // Without a source filter, Google curates a sample from all selected albums.
  const query = new URLSearchParams({ deviceId, pageSize: "100" });
  const { mediaItems } = await googleJson(`${ambientUrl}/mediaItems?${query}`, {
    headers: { Authorization: `Bearer ${token.access_token}` },
  });
  const photos: Photo[] = [];
  for (const item of Array.isArray(mediaItems) ? mediaItems : []) {
    const photo = parsePhoto(item);
    if (photo) photos.push(photo);
  }
  return photos;
}
