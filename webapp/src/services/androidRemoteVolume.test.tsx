import { act, render, screen } from "@testing-library/react";
import RemoteVolumeHud from "../components/RemoteVolumeHud";
import {
  ANDROID_REMOTE_VOLUME_EVENT,
  notifyRemoteVolumeHud,
  subscribeAndroidRemoteVolume,
  syncAndroidRemoteVolumeState,
} from "./androidRemoteVolume";

describe("androidRemoteVolume", () => {
  afterEach(() => {
    delete (window as unknown as { musicdeckAndroidRemoteVolume?: unknown }).musicdeckAndroidRemoteVolume;
    jest.useRealTimers();
  });

  test("posts clamped remote volume sync state to the Android WebMessage bridge", () => {
    const postMessage = jest.fn();
    (window as unknown as { musicdeckAndroidRemoteVolume?: { postMessage: jest.Mock } })
      .musicdeckAndroidRemoteVolume = { postMessage };

    syncAndroidRemoteVolumeState({ active: true, volume: 0.456, deviceName: "Gaming PC" });
    expect(postMessage).toHaveBeenCalledWith(JSON.stringify({
      active: true,
      volume: 0.46,
      deviceName: "Gaming PC",
    }));

    syncAndroidRemoteVolumeState({ active: false, volume: 2, deviceName: null });
    expect(postMessage).toHaveBeenLastCalledWith(JSON.stringify({
      active: false,
      volume: 1,
      deviceName: null,
    }));
  });

  test("is a safe no-op when the Android bridge is absent", () => {
    expect(() => syncAndroidRemoteVolumeState({ active: true, volume: 0.5, deviceName: "PC" })).not.toThrow();
  });

  test("subscribes to Android hardware volume events and clamps values", () => {
    const handler = jest.fn();
    const unsubscribe = subscribeAndroidRemoteVolume(handler);

    window.dispatchEvent(new CustomEvent(ANDROID_REMOTE_VOLUME_EVENT, {
      detail: { volume: 0.65, direction: 1 },
    }));
    window.dispatchEvent(new CustomEvent(ANDROID_REMOTE_VOLUME_EVENT, {
      detail: { volume: -0.2, direction: -1 },
    }));
    window.dispatchEvent(new CustomEvent(ANDROID_REMOTE_VOLUME_EVENT, {
      detail: { volume: Number.NaN, direction: 1 },
    }));

    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenNthCalledWith(1, { volume: 0.65, direction: 1 });
    expect(handler).toHaveBeenNthCalledWith(2, { volume: 0, direction: -1 });

    unsubscribe();
  });

  test("RemoteVolumeHud renders remote device name, percent, and fill bar, then auto-hides", () => {
    jest.useFakeTimers();
    const { container } = render(<RemoteVolumeHud />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    act(() => {
      notifyRemoteVolumeHud({ volume: 0.35, deviceName: "Gaming PC" });
    });

    const hud = screen.getByRole("status");
    expect(hud).toHaveTextContent("Gaming PC");
    expect(hud).toHaveTextContent("35%");
    expect(container.querySelector(".remote-volume-hud__fill")).toHaveStyle({ width: "35%" });
    expect(container.querySelector(".remote-volume-hud__thumb")).toHaveStyle({ left: "35%" });

    act(() => {
      jest.advanceTimersByTime(1900);
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
