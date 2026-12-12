import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  removeContainer: vi.fn(),
  removeVolume: vi.fn(),
  createContainer: vi.fn(),
  getContainer: vi.fn(),
  inspect: vi.fn(),
  stop: vi.fn(),
  restart: vi.fn(),
}));

vi.mock("dockerode", () => ({
  default: class {
    listImages = vi.fn(async () => [{}]);
    createContainer = mocks.createContainer;
    getContainer = mocks.getContainer;
    getVolume = () => ({ remove: mocks.removeVolume });
  },
}));

import { shutdownGraceSeconds, useDocker } from "../../server/utils/useDocker";

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function provision() {
  vi.stubGlobal("useRuntimeConfig", () => ({
    docker: { hosts: { default: {} } },
  }));
  mocks.createContainer.mockResolvedValue({
    id: "container",
    start: mocks.start,
    remove: mocks.removeContainer,
  });
  mocks.getContainer.mockReturnValue({
    inspect: mocks.inspect,
    stop: mocks.stop,
    restart: mocks.restart,
    remove: mocks.removeContainer,
  });
  return useDocker().provisionServer;
}

describe("server import provisioning", () => {
  it("allows imported servers to save while preserving ordinary server timeouts", () => {
    expect(shutdownGraceSeconds(null)).toBe(10);
    expect(shutdownGraceSeconds({ IMPORTED_PACKAGE: true })).toBe(330);
    expect(
      shutdownGraceSeconds({ IMPORTED_PACKAGE: true }, [
        "STOP_DURATION=420",
        "STOP_SERVER_ANNOUNCE_DELAY=45",
      ])
    ).toBe(495);
    expect(
      shutdownGraceSeconds({ IMPORTED_PACKAGE: true }, ["STOP_DURATION=0"])
    ).toBe(-1);
  });
  it("only starts after preparation succeeds", async () => {
    const prepare = vi.fn(async () => {
      expect(mocks.start).not.toHaveBeenCalled();
    });

    await provision()({
      name: "mc-test",
      image: "image",
      env: {},
      labels: {},
      volume: "mc-test",
      prepare,
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(mocks.createContainer).toHaveBeenCalledTimes(2);
    expect(mocks.createContainer.mock.calls[0]?.[0]).toMatchObject({
      Labels: { "mcsm.helper": "true" },
      HostConfig: { NetworkMode: "none", RestartPolicy: { Name: "no" } },
    });
  });

  it("uses the imported server grace period for creation, stopping, restarting and removal", async () => {
    provision();
    const config = JSON.stringify({ IMPORTED_PACKAGE: true });
    const environment = ["STOP_DURATION=300"];
    mocks.inspect.mockResolvedValue({
      Config: { Labels: { "mcsm.config": config }, Env: environment },
    });
    const docker = useDocker();
    await docker.provisionServer({
      name: "mc-test",
      image: "image",
      env: { STOP_DURATION: "300" },
      labels: { "mcsm.config": config },
      volume: "mc-test",
    });
    expect(mocks.createContainer.mock.calls[0]?.[0]).toMatchObject({
      StopTimeout: 330,
    });
    await docker.stopServer("mc-test");
    await docker.restartServer("mc-test");
    await docker.removeServer("mc-test");
    expect(mocks.stop).toHaveBeenCalledTimes(2);
    expect(mocks.stop).toHaveBeenCalledWith({ t: 330 });
    expect(mocks.restart).toHaveBeenCalledWith({ t: 330 });
    expect(mocks.removeContainer).toHaveBeenCalledOnce();
  });

  it("does not forcibly remove a server when stopping it fails", async () => {
    provision();
    mocks.inspect.mockResolvedValue({ Config: {} });
    mocks.stop.mockRejectedValueOnce(new Error("Docker unavailable"));
    await expect(useDocker().removeServer("mc-test")).rejects.toThrow(
      "Docker unavailable"
    );
    expect(mocks.removeContainer).not.toHaveBeenCalled();
  });

  it("removes the new container and volume without starting when preparation fails", async () => {
    await expect(
      provision()({
        name: "mc-test",
        image: "image",
        env: {},
        labels: {},
        volume: "mc-test",
        prepare: async () => {
          throw new Error("bad package");
        },
      })
    ).rejects.toThrow("bad package");
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.removeContainer).toHaveBeenCalledOnce();
    expect(mocks.removeVolume).toHaveBeenCalledOnce();
  });

  it("keeps ordinary server creation to a single container", async () => {
    await provision()({
      name: "mc-test",
      image: "image",
      env: {},
      labels: {},
      volume: "mc-test",
    });
    expect(mocks.createContainer).toHaveBeenCalledOnce();
    expect(mocks.start).toHaveBeenCalledOnce();
  });

  it("reports failed cleanup instead of hiding an incomplete import", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.removeVolume.mockRejectedValueOnce(new Error("volume in use"));
    await expect(
      provision()({
        name: "mc-test",
        image: "image",
        env: {},
        labels: {},
        volume: "mc-test",
        prepare: async () => {
          throw new Error("bad package");
        },
      })
    ).rejects.toThrow("cleanup was incomplete");
    expect(mocks.start).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
