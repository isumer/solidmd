export const WINDOW_CHANNELS = {
  toggleFullScreen: "window:toggle-full-screen",
  setFullScreen: "window:set-full-screen",
  fullScreenChanged: "window:full-screen-changed",
} as const;

export type ToggleFullScreenRequest = Record<never, never>;

export interface SetFullScreenRequest {
  readonly fullScreen: boolean;
}

export interface FullScreenChangedMessage {
  readonly fullScreen: boolean;
}

function isEmptyRequest(value: unknown): value is ToggleFullScreenRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    return Reflect.ownKeys(value).length === 0;
  } catch {
    return false;
  }
}

function isSetFullScreenRequest(value: unknown): value is SetFullScreenRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 1 || keys[0] !== "fullScreen") {
      return false;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, "fullScreen");
    return descriptor !== undefined && "value" in descriptor &&
      typeof descriptor.value === "boolean";
  } catch {
    return false;
  }
}

export const windowContracts = {
  toggleFullScreen: {
    channel: WINDOW_CHANNELS.toggleFullScreen,
    validate: isEmptyRequest,
  },
  setFullScreen: {
    channel: WINDOW_CHANNELS.setFullScreen,
    validate: isSetFullScreenRequest,
  },
} as const;
