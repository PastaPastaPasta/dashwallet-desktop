// Scan with Camera's model: the camera runs only while the sheet is open, frames go to the image
// decoder until one has a code, and a refused or missing camera says so.

import { describe, expect, it, vi } from "vitest";
import { appError } from "../onboarding/testWorld";
import { cameraFailure, CameraScanModel, cameraSupported, FRAME_INTERVAL_MS, type CameraEnv, type CameraMedia } from "./cameraScan";

type FakeTrack = { stop: ReturnType<typeof vi.fn>; stopped: boolean; end: () => void; deviceId: string };

function fakeStream(deviceId: string) {
  const ended: (() => void)[] = [];
  const track: FakeTrack = {
    stopped: false,
    deviceId,
    stop: vi.fn(() => {
      track.stopped = true;
    }),
    end: () => ended.forEach((f) => f()),
  };
  const mediaTrack = {
    stop: track.stop,
    getSettings: () => ({ deviceId }),
    addEventListener: (_: string, f: () => void) => ended.push(f),
  };
  const stream = { getTracks: () => [mediaTrack], getVideoTracks: () => [mediaTrack] } as unknown as MediaStream;
  return { stream, track };
}

const domError = (name: string) => Object.assign(new Error(name), { name });

function setup(over: { getUserMedia?: CameraMedia["getUserMedia"]; decode?: CameraEnv["decode"]; media?: "none" } = {}) {
  const tracks: FakeTrack[] = [];
  const getUserMedia = vi.fn(
    over.getUserMedia ??
      (async (c?: MediaStreamConstraints) => {
        const video = c?.video as MediaTrackConstraints;
        const id = ((video.deviceId as ConstrainDOMStringParameters | undefined)?.exact as string | undefined) ?? "front";
        const { stream, track } = fakeStream(id);
        tracks.push(track);
        return stream;
      }),
  );
  const enumerateDevices = vi.fn(async () => [
    { kind: "audioinput", deviceId: "mic", label: "Microphone" },
    { kind: "videoinput", deviceId: "front", label: "FaceTime HD Camera" },
    { kind: "videoinput", deviceId: "usb", label: "" },
  ] as MediaDeviceInfo[]);
  const waits: number[] = [];
  const decode = vi.fn(over.decode ?? (async () => Promise.reject(appError("app.no_qr_code"))));
  // An EventTarget, as MediaDevices is: `devicechange` reaches the model through it.
  const media = Object.assign(new EventTarget(), { getUserMedia, enumerateDevices });
  const env: CameraEnv = {
    media: over.media === "none" ? undefined : media,
    decode,
    wait: async (ms) => {
      waits.push(ms);
      await Promise.resolve();
    },
  };
  const onCodes = vi.fn();
  const model = new CameraScanModel(env, onCodes);
  return { model, media, getUserMedia, enumerateDevices, decode, onCodes, tracks, waits };
}

const settle = async (times = 20) => {
  for (let i = 0; i < times; i++) await Promise.resolve();
};

describe("Scan with Camera", () => {
  it("decodes frames through the image decoder until one has a code, then stops the camera and hands the codes over once", async () => {
    const frames = ["f1", "f2", "f3"];
    const decode = vi
      .fn<CameraEnv["decode"]>()
      .mockRejectedValueOnce(appError("app.no_qr_code"))
      .mockResolvedValueOnce(["  "])
      .mockResolvedValueOnce(["", "dash:yQ5k111111111111111111111111111111?amount=1"]);
    const { model, getUserMedia, decode: d, onCodes, tracks, waits } = setup({ decode });
    model.attach(async () => frames.shift() ?? null);
    await model.start();
    expect(getUserMedia).toHaveBeenCalledWith({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    await settle();
    expect(d.mock.calls.map((c) => c[0])).toEqual(["f1", "f2", "f3"]);
    expect(waits).toEqual([FRAME_INTERVAL_MS, FRAME_INTERVAL_MS]);
    // Blank texts are no code; the frame's other text is.
    expect(onCodes).toHaveBeenCalledTimes(1);
    expect(onCodes).toHaveBeenCalledWith(["dash:yQ5k111111111111111111111111111111?amount=1"]);
    expect(tracks[0].stopped).toBe(true);
    expect(model.stream).toBeNull();
    expect(model.state).toEqual({ kind: "closed" });
  });

  it("lists the cameras (no microphones) and switches: the old camera stops before the new one starts", async () => {
    const { model, getUserMedia, tracks } = setup();
    await model.start();
    expect(model.state).toEqual({
      kind: "live",
      deviceId: "front",
      cameras: [
        { deviceId: "front", label: "FaceTime HD Camera" },
        { deviceId: "usb", label: "" },
      ],
    });
    await model.pick("front");
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    const switching = model.pick("usb");
    expect(tracks[0].stopped).toBe(true);
    await switching;
    expect(getUserMedia).toHaveBeenLastCalledWith({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, deviceId: { exact: "usb" } }, audio: false });
    expect(model.state).toMatchObject({ kind: "live", deviceId: "usb" });
    model.close();
    expect(tracks[1].stopped).toBe(true);
  });

  it("stops the camera on close, and a camera that starts after the sheet closed is stopped at once", async () => {
    const open = setup();
    open.model.attach(async () => "frame");
    await open.model.start();
    open.model.close();
    await settle();
    expect(open.tracks[0].stopped).toBe(true);
    const decodes = open.decode.mock.calls.length;
    await settle();
    expect(open.decode.mock.calls.length).toBe(decodes);
    expect(open.onCodes).not.toHaveBeenCalled();

    let grant!: (s: MediaStream) => void;
    const late = fakeStream("front");
    const slow = setup({ getUserMedia: () => new Promise<MediaStream>((r) => (grant = r)) });
    const starting = slow.model.start();
    expect(slow.model.state).toEqual({ kind: "starting" });
    slow.model.close();
    grant(late.stream);
    await starting;
    expect(late.track.stopped).toBe(true);
    expect(slow.model.stream).toBeNull();
    expect(slow.model.state).toEqual({ kind: "closed" });
  });

  it("a frame's codes that arrive after close or a camera switch are dropped", async () => {
    let answer!: (texts: string[]) => void;
    const decode = vi.fn<CameraEnv["decode"]>(() => new Promise<string[]>((r) => (answer = r)));
    const closed = setup({ decode });
    closed.model.attach(async () => "frame");
    await closed.model.start();
    await settle();
    expect(decode).toHaveBeenCalledTimes(1);
    closed.model.close();
    answer(["dash:late"]);
    await settle();
    expect(closed.onCodes).not.toHaveBeenCalled();

    const switched = setup({ decode });
    switched.model.attach(async () => "frame");
    await switched.model.start();
    await settle();
    const first = answer;
    await switched.model.pick("usb");
    first(["dash:from-the-old-camera"]);
    await settle();
    expect(switched.onCodes).not.toHaveBeenCalled();
    expect(switched.tracks[0].stopped).toBe(true);
    switched.model.close();
  });

  it("a close, pause or restart while the camera list is pending stops the camera at once", async () => {
    for (const end of ["close", "pause", "restart"] as const) {
      const { model, enumerateDevices, tracks } = setup();
      let list!: (d: MediaDeviceInfo[]) => void;
      enumerateDevices.mockImplementationOnce(() => new Promise<MediaDeviceInfo[]>((r) => (list = r)));
      const starting = model.start();
      await settle();
      expect(tracks).toHaveLength(1);
      expect(model.state).toEqual({ kind: "starting" });
      const restarted = end === "close" ? model.close() : end === "pause" ? model.pause() : model.start();
      // Stopped before the list arrives.
      expect(tracks[0].stopped).toBe(true);
      list([]);
      await starting;
      await restarted;
      expect(model.state.kind).toBe(end === "close" ? "closed" : end === "pause" ? "paused" : "live");
      if (end === "restart") {
        expect(tracks).toHaveLength(2);
        expect(tracks[1].stopped).toBe(false);
        expect(model.stream).not.toBeNull();
        model.close();
      } else {
        expect(model.stream).toBeNull();
      }
    }
  });

  it("a hidden window stops the camera; Try Again starts it", async () => {
    const { model, tracks, getUserMedia } = setup();
    await model.start();
    model.pause();
    expect(tracks[0].stopped).toBe(true);
    expect(model.state).toEqual({ kind: "paused" });
    model.pause();
    expect(model.state).toEqual({ kind: "paused" });
    await model.start();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(model.state.kind).toBe("live");
    model.close();
    model.pause();
    expect(model.state).toEqual({ kind: "closed" });
  });

  it("a denied permission says so and Try Again asks again", async () => {
    const getUserMedia = vi.fn<CameraMedia["getUserMedia"]>().mockRejectedValueOnce(domError("NotAllowedError"));
    const { model, onCodes } = setup({ getUserMedia });
    await model.start();
    expect(model.state).toEqual({ kind: "denied" });
    expect(model.stream).toBeNull();
    getUserMedia.mockResolvedValueOnce(fakeStream("front").stream);
    await model.start();
    expect(model.state.kind).toBe("live");
    model.close();
    expect(onCodes).not.toHaveBeenCalled();
  });

  it("no camera, a busy camera, and a web view without camera support each say so", async () => {
    const none = setup({ getUserMedia: () => Promise.reject(domError("NotFoundError")) });
    await none.model.start();
    expect(none.model.state).toEqual({ kind: "noCamera" });

    const busy = setup({ getUserMedia: () => Promise.reject(domError("NotReadableError")) });
    await busy.model.start();
    expect(busy.model.state).toEqual({ kind: "unavailable" });

    const unsupported = setup({ media: "none" });
    await unsupported.model.start();
    expect(unsupported.model.state).toEqual({ kind: "unsupported" });
  });

  it("a camera that stops on its own is asked for again once, so the sheet says why", async () => {
    // Unplugged with another camera there: scanning goes on with it.
    const other = setup();
    await other.model.start();
    other.tracks[0].end();
    expect(other.tracks[0].stopped).toBe(true);
    await settle();
    expect(other.model.state.kind).toBe("live");
    expect(other.tracks).toHaveLength(2);
    // It stops again: not asked a third time.
    other.tracks[1].end();
    expect(other.model.state).toEqual({ kind: "unavailable" });
    expect(other.tracks[1].stopped).toBe(true);
    expect(other.onCodes).not.toHaveBeenCalled();

    // The permission revoked while in use (System Settings): the permission's message, not "another app".
    const revoked = setup();
    await revoked.model.start();
    revoked.getUserMedia.mockRejectedValueOnce(domError("NotAllowedError"));
    revoked.tracks[0].end();
    await settle();
    expect(revoked.model.state).toEqual({ kind: "denied" });
    expect(revoked.tracks[0].stopped).toBe(true);
    // Try Again is the user's: it may ask again after another stop.
    await revoked.model.start();
    revoked.tracks[1].end();
    await settle();
    expect(revoked.model.state.kind).toBe("live");
    revoked.model.close();
  });

  it("a camera plugged in while the sheet is open joins the picker; closing stops listening", async () => {
    const { model, media, enumerateDevices } = setup();
    await model.start();
    expect(model.state).toMatchObject({ kind: "live", cameras: [{ deviceId: "front" }, { deviceId: "usb" }] });
    enumerateDevices.mockResolvedValueOnce([
      { kind: "videoinput", deviceId: "front", label: "FaceTime HD Camera" },
      { kind: "videoinput", deviceId: "usb", label: "" },
      { kind: "videoinput", deviceId: "doc", label: "Document Camera" },
    ] as MediaDeviceInfo[]);
    media.dispatchEvent(new Event("devicechange"));
    await settle();
    expect(model.state).toMatchObject({ kind: "live", deviceId: "front", cameras: [{ deviceId: "front" }, { deviceId: "usb" }, { deviceId: "doc", label: "Document Camera" }] });
    model.close();
    const calls = enumerateDevices.mock.calls.length;
    media.dispatchEvent(new Event("devicechange"));
    await settle();
    expect(enumerateDevices.mock.calls.length).toBe(calls);
  });

  it("the camera comes back with the window, and only after a pause", async () => {
    const { model, getUserMedia, tracks } = setup();
    await model.start();
    await model.resume();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    model.pause();
    expect(tracks[0].stopped).toBe(true);
    await model.resume();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(model.state.kind).toBe("live");
    model.close();
    await model.resume();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("a restart the user did not ask for keeps the camera they picked, or falls back when it is gone", async () => {
    const { model, getUserMedia, tracks } = setup();
    await model.start();
    await model.pick("usb");
    model.pause();
    await model.resume();
    expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({ video: expect.objectContaining({ deviceId: { exact: "usb" } }) }));
    expect(model.state).toMatchObject({ kind: "live", deviceId: "usb" });
    // Try Again from paused also keeps the camera the user picked.
    model.pause();
    await model.retry();
    expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({ video: expect.objectContaining({ deviceId: { exact: "usb" } }) }));
    expect(model.state).toMatchObject({ kind: "live", deviceId: "usb" });
    // The USB camera unplugged: asked again, it is gone, so the default camera takes over.
    getUserMedia.mockRejectedValueOnce(domError("OverconstrainedError"));
    tracks.at(-1)!.end();
    await settle();
    expect(getUserMedia.mock.calls.at(-1)![0]).toEqual({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    expect(model.state).toMatchObject({ kind: "live", deviceId: "front" });
    model.close();
  });

  it("offers the camera only where the web view has getUserMedia", () => {
    expect(cameraSupported(undefined)).toBe(false);
    expect(cameraSupported({})).toBe(false);
    expect(cameraSupported({ enumerateDevices: async () => [] })).toBe(false);
    expect(cameraSupported({ getUserMedia: async () => ({}) as MediaStream })).toBe(true);
  });

  it("maps getUserMedia's refusals", () => {
    expect(cameraFailure(domError("NotAllowedError"))).toBe("denied");
    expect(cameraFailure(domError("SecurityError"))).toBe("denied");
    expect(cameraFailure(domError("NotFoundError"))).toBe("noCamera");
    expect(cameraFailure(domError("OverconstrainedError"))).toBe("noCamera");
    expect(cameraFailure(domError("NotReadableError"))).toBe("unavailable");
    expect(cameraFailure(domError("AbortError"))).toBe("unavailable");
    expect(cameraFailure(new TypeError("no getUserMedia"))).toBe("unsupported");
    expect(cameraFailure("odd")).toBe("unavailable");
  });
});
