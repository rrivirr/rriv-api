import { assert, assertEquals } from "@std/assert";
import { prisma, resetDb } from "../support/db.ts";
import { startHarness } from "../support/harness.ts";
import { apiFetch, listen } from "../support/http.ts";
import {
  createAccount,
  createOwnedDeviceContext,
} from "../support/factories.ts";

type Harness = Awaited<ReturnType<typeof startHarness>>;

const json = (body: unknown) => JSON.stringify(body);

const authFor = async (harness: Harness, accountId: string) => ({
  authorization: `Bearer ${await harness.tokenFor(accountId)}`,
});

const seedDrivers = async (accountId: string) => {
  const sensor = await prisma.sensorDriver.create({
    data: {
      name: "generic",
      validation: { type: "object" },
      creatorId: accountId,
    },
  });
  const datalogger = await prisma.dataloggerDriver.create({
    data: {
      name: "rriv",
      validation: { type: "object" },
      creatorId: accountId,
    },
  });
  return { sensorDriverId: sensor.id, dataloggerDriverId: datalogger.id };
};

Deno.test("library configs: owners edit name, description and visibility; official stays public", async () => {
  const harness = await startHarness();
  const server = await listen();
  try {
    await resetDb();
    const owner = await createAccount();
    const admin = await createAccount({ email: "admin@test.local" });
    const stranger = await createAccount();
    harness.authApi.seed([
      { user: `user:${admin.id}`, relation: "admin", object: "system:rriv" },
    ]);
    const drivers = await seedDrivers(owner.id);
    const ownerAuth = await authFor(harness, owner.id);
    const adminAuth = await authFor(harness, admin.id);
    const strangerAuth = await authFor(harness, stranger.id);

    const created = await apiFetch(server.url, "/sensor/libraryConfig", {
      method: "POST",
      headers: ownerAuth,
      body: json({
        name: "ph-probe",
        config: { type: "ph", pin: 3 },
        sensorName: "ph",
        sensorDriverId: drivers.sensorDriverId,
        firmwareVersion: "1.4.0",
      }),
    });
    assertEquals(created.status, 201);
    const { id } = await created.json();

    // Rename, describe, publish.
    const patched = await apiFetch(server.url, `/sensor/libraryConfig/${id}`, {
      method: "PATCH",
      headers: ownerAuth,
      body: json({
        name: "ph-standard",
        description: "field kit",
        isPublic: true,
      }),
    });
    assertEquals(patched.status, 200);
    const body = await patched.json();
    assertEquals([body.name, body.description, body.isPublic], [
      "ph-standard",
      "field kit",
      true,
    ]);

    // The detail says whose it is.
    const mine = await apiFetch(server.url, `/sensor/libraryConfig/${id}`, {
      headers: ownerAuth,
    });
    assertEquals((await mine.json()).isMine, true);
    const theirs = await apiFetch(server.url, `/sensor/libraryConfig/${id}`, {
      headers: strangerAuth,
    });
    assertEquals((await theirs.json()).isMine, false);

    // Nothing to update / someone else's config.
    assertEquals(
      (await apiFetch(server.url, `/sensor/libraryConfig/${id}`, {
        method: "PATCH",
        headers: ownerAuth,
        body: json({}),
      })).status,
      422,
    );
    assertEquals(
      (await apiFetch(server.url, `/sensor/libraryConfig/${id}`, {
        method: "PATCH",
        headers: strangerAuth,
        body: json({ name: "mine-now" }),
      })).status,
      404,
    );

    // A name the owner already uses.
    const other = await apiFetch(server.url, "/sensor/libraryConfig", {
      method: "POST",
      headers: ownerAuth,
      body: json({
        name: "ec-probe",
        config: { type: "ec" },
        sensorName: "ec",
        sensorDriverId: drivers.sensorDriverId,
      }),
    });
    assertEquals(other.status, 201);
    assertEquals(
      (await apiFetch(
        server.url,
        `/sensor/libraryConfig/${(await other.json()).id}`,
        {
          method: "PATCH",
          headers: ownerAuth,
          body: json({ name: "ph-standard" }),
        },
      )).status,
      409,
    );

    // Only admins mark configs official.
    const officialPath = `/admin/libraryConfig/sensor/${id}`;
    assertEquals(
      (await apiFetch(server.url, officialPath, {
        method: "PATCH",
        headers: ownerAuth,
        body: json({ isOfficial: true }),
      })).status,
      403,
    );
    const marked = await apiFetch(server.url, officialPath, {
      method: "PATCH",
      headers: adminAuth,
      body: json({ isOfficial: true }),
    });
    assertEquals(marked.status, 200);
    assertEquals((await marked.json()).isOfficial, true);

    // Listed under official; the owner can't make it private.
    const official = await apiFetch(
      server.url,
      "/sensor/libraryConfig?isPublic=true&isOfficial=true",
      { headers: strangerAuth },
    );
    assertEquals((await official.json()).map((c: { id: string }) => c.id), [
      id,
    ]);
    assertEquals(
      (await apiFetch(server.url, `/sensor/libraryConfig/${id}`, {
        method: "PATCH",
        headers: ownerAuth,
        body: json({ isPublic: false }),
      })).status,
      409,
    );

    // Unmarked: private is allowed again.
    await apiFetch(server.url, officialPath, {
      method: "PATCH",
      headers: adminAuth,
      body: json({ isOfficial: false }),
    });
    assertEquals(
      (await apiFetch(server.url, `/sensor/libraryConfig/${id}`, {
        method: "PATCH",
        headers: ownerAuth,
        body: json({ isPublic: false }),
      })).status,
      200,
    );

    // Marking a private config official makes it public.
    const dl = await apiFetch(server.url, "/datalogger/libraryConfig", {
      method: "POST",
      headers: ownerAuth,
      body: json({
        name: "dl-default",
        dataloggerDriverId: drivers.dataloggerDriverId,
        config: { interval: 15 },
      }),
    });
    const dlId = (await dl.json()).id;
    const dlMarked = await apiFetch(
      server.url,
      `/admin/libraryConfig/datalogger/${dlId}`,
      { method: "PATCH", headers: adminAuth, body: json({ isOfficial: true }) },
    );
    assertEquals((await dlMarked.json()).isPublic, true);

    // Unknown config.
    assertEquals(
      (await apiFetch(
        server.url,
        `/admin/libraryConfig/system/${crypto.randomUUID()}`,
        {
          method: "PATCH",
          headers: adminAuth,
          body: json({ isOfficial: true }),
        },
      )).status,
      404,
    );
  } finally {
    await server.close();
    await harness.stop();
  }
});

Deno.test("saved snapshots: rename and delete your own only", async () => {
  const harness = await startHarness();
  const server = await listen();
  try {
    await resetDb();
    const { account, device, context } = await createOwnedDeviceContext();
    harness.authApi.seed([{
      user: `user:${account.id}`,
      relation: "owner",
      object: `context:${context.id}`,
    }]);
    const { sensorDriverId } = await seedDrivers(account.id);
    const auth = await authFor(harness, account.id);
    const stranger = await createAccount();
    const strangerAuth = await authFor(harness, stranger.id);

    await apiFetch(server.url, "/sensor/config", {
      method: "POST",
      headers: auth,
      body: json({
        name: "ph",
        config: { type: "ph" },
        sensorDriverId,
        deviceId: device.id,
        contextId: context.id,
        singlePropertyChange: false,
        createdAt: new Date().toISOString(),
      }),
    });
    const save = (name: string) =>
      apiFetch(server.url, "/configSnapshot/save", {
        method: "POST",
        headers: auth,
        body: json({ name, deviceId: device.id, contextId: context.id }),
      });
    const first = await (await save("before-trip")).json();
    await save("after-trip");

    const rename = (id: string, name: string, headers = auth) =>
      apiFetch(server.url, `/configSnapshot/${id}`, {
        method: "PATCH",
        headers,
        body: json({ name }),
      });
    assertEquals((await rename(first.id, "after-trip")).status, 409);
    assertEquals(
      (await rename(first.id, "pre-season", strangerAuth)).status,
      404,
    );
    const renamed = await rename(first.id, "pre-season");
    assertEquals(renamed.status, 200);
    assertEquals((await renamed.json()).name, "pre-season");

    assertEquals(
      (await apiFetch(server.url, `/configSnapshot/${first.id}`, {
        method: "DELETE",
        headers: strangerAuth,
      })).status,
      404,
    );
    assertEquals(
      (await apiFetch(server.url, `/configSnapshot/${first.id}`, {
        method: "DELETE",
        headers: auth,
      })).status,
      204,
    );
    const listed = await (await apiFetch(server.url, "/configSnapshot", {
      headers: auth,
    })).json();
    assertEquals(listed.map((s: { name: string }) => s.name), ["after-trip"]);

    // The name is free again once deleted.
    assertEquals((await save("pre-season")).status, 201);
  } finally {
    await server.close();
    await harness.stop();
  }
});

Deno.test("version numbers come from the API: a client can't choose one", async () => {
  const harness = await startHarness();
  const server = await listen();
  try {
    await resetDb();
    const owner = await createAccount();
    const drivers = await seedDrivers(owner.id);
    const auth = await authFor(harness, owner.id);
    const post = (path: string, body: unknown) =>
      apiFetch(server.url, path, {
        method: "POST",
        headers: auth,
        body: json(body),
      });

    const kinds = [
      {
        base: "/sensor/libraryConfig",
        create: {
          name: "ph-probe",
          sensorName: "ph",
          sensorDriverId: drivers.sensorDriverId,
          config: { type: "ph", pin: 1 },
        },
        next: (n: number) => ({
          sensorName: "ph",
          sensorDriverId: drivers.sensorDriverId,
          config: { type: "ph", pin: n },
        }),
        versions: (id: string) =>
          prisma.sensorLibraryConfigVersion.findMany({
            where: { sensorLibraryConfigId: id },
            orderBy: { createdAt: "asc" },
          }),
      },
      {
        base: "/datalogger/libraryConfig",
        create: {
          name: "dl-base",
          dataloggerDriverId: drivers.dataloggerDriverId,
          config: { interval: 1 },
        },
        next: (n: number) => ({
          dataloggerDriverId: drivers.dataloggerDriverId,
          config: { interval: n },
        }),
        versions: (id: string) =>
          prisma.dataloggerLibraryConfigVersion.findMany({
            where: { dataloggerLibraryConfigId: id },
            orderBy: { createdAt: "asc" },
          }),
      },
      {
        base: "/configSnapshot/libraryConfig",
        create: {
          name: "station",
          dataloggerDriverId: drivers.dataloggerDriverId,
          datalogger: { interval: 1 },
          sensors: [],
        },
        next: (n: number) => ({
          dataloggerDriverId: drivers.dataloggerDriverId,
          datalogger: { interval: n },
          sensors: [],
        }),
        versions: (id: string) =>
          prisma.systemLibraryConfigVersion.findMany({
            where: { systemLibraryConfigId: id },
            orderBy: { createdAt: "asc" },
          }),
      },
    ];

    for (const kind of kinds) {
      // Creating with a version, or publishing one, is refused outright.
      assertEquals(
        (await post(kind.base, { ...kind.create, version: 7 })).status,
        422,
        `${kind.base}: version on create`,
      );
      const { id } = await (await post(kind.base, kind.create)).json();
      assertEquals(
        (await post(`${kind.base}/${id}/version`, {
          ...kind.next(2),
          version: 1,
        }))
          .status,
        422,
        `${kind.base}: version on publish`,
      );

      // Versions are numbered in order by the API.
      await post(`${kind.base}/${id}/version`, kind.next(2));
      await post(`${kind.base}/${id}/version`, kind.next(3));
      assertEquals(
        (await kind.versions(id)).map((v) => v.version),
        [1, 2, 3],
        kind.base,
      );
    }
  } finally {
    await server.close();
    await harness.stop();
  }
});

Deno.test("library configs must pass the driver schema, like device uploads", async () => {
  const harness = await startHarness();
  const server = await listen();
  try {
    await resetDb();
    const owner = await createAccount();
    // A permissive driver that sorts first: the chosen driver must be used.
    await prisma.sensorDriver.create({
      data: {
        name: "aaa-any",
        validation: { type: "object" },
        creatorId: owner.id,
      },
    });
    const typed = await prisma.sensorDriver.create({
      data: {
        name: "typed",
        validation: {
          type: "object",
          properties: {
            type: { type: "string" },
            wait_time: { type: "number" },
          },
          required: ["type"],
        },
        creatorId: owner.id,
      },
    });
    const rriv = await prisma.dataloggerDriver.create({
      data: {
        name: "rriv",
        validation: {
          type: "object",
          properties: { sleep_interval: { type: "number" } },
        },
        creatorId: owner.id,
      },
    });
    const drivers = { sensorDriverId: typed.id, dataloggerDriverId: rriv.id };
    const auth = await authFor(harness, owner.id);
    const post = (path: string, body: unknown) =>
      apiFetch(server.url, path, {
        method: "POST",
        headers: auth,
        body: json(body),
      });

    // Sensor without its required type, or with a wrongly typed setting.
    assertEquals(
      (await post("/sensor/libraryConfig", {
        name: "no-type",
        sensorName: "ph",
        sensorDriverId: drivers.sensorDriverId,
        config: { wait_time: 1 },
      })).status,
      422,
    );
    const ok = await post("/sensor/libraryConfig", {
      name: "ph-probe",
      sensorName: "ph",
      sensorDriverId: drivers.sensorDriverId,
      config: { type: "ph", wait_time: 1 },
    });
    assertEquals(ok.status, 201);
    const { id } = await ok.json();
    assertEquals(
      (await post(`/sensor/libraryConfig/${id}/version`, {
        sensorName: "ph",
        sensorDriverId: drivers.sensorDriverId,
        config: { type: "ph", wait_time: "soon" },
      })).status,
      422,
    );

    // Whole device: the datalogger and every sensor are checked.
    assertEquals(
      (await post("/configSnapshot/libraryConfig", {
        name: "station",
        dataloggerDriverId: drivers.dataloggerDriverId,
        datalogger: { sleep_interval: "often" },
        sensors: [],
      })).status,
      422,
    );
    assertEquals(
      (await post("/configSnapshot/libraryConfig", {
        name: "station",
        dataloggerDriverId: drivers.dataloggerDriverId,
        datalogger: { sleep_interval: 15 },
        sensors: [{
          name: "ph",
          sensorDriverId: drivers.sensorDriverId,
          wait_time: 1,
        }],
      })).status,
      422,
    );
    assertEquals(
      (await post("/configSnapshot/libraryConfig", {
        name: "station",
        dataloggerDriverId: drivers.dataloggerDriverId,
        datalogger: { sleep_interval: 15 },
        sensors: [{
          name: "ph",
          sensorDriverId: drivers.sensorDriverId,
          type: "ph",
        }],
      })).status,
      201,
    );

    // The driver is the client's choice: required, and must exist.
    assertEquals(
      (await post("/sensor/libraryConfig", {
        name: "no-driver",
        sensorName: "ph",
        config: { type: "ph" },
      })).status,
      422,
    );
    assertEquals(
      (await post("/sensor/libraryConfig", {
        name: "bad-driver",
        sensorName: "ph",
        sensorDriverId: crypto.randomUUID(),
        config: { type: "ph" },
      })).status,
      422,
    );
    // Stored with the chosen driver, not the first one.
    const stored = await prisma.sensorLibraryConfigVersion.findFirstOrThrow({
      where: { SensorLibraryConfig: { name: "ph-probe" } },
      select: { SensorConfig: { select: { sensorDriverId: true } } },
    });
    assertEquals(stored.SensorConfig.sensorDriverId, typed.id);
  } finally {
    await server.close();
    await harness.stop();
  }
});

Deno.test("datalogger and whole-device library configs: owners edit, isMine, official stays public", async () => {
  const harness = await startHarness();
  const server = await listen();
  try {
    await resetDb();
    const owner = await createAccount();
    const admin = await createAccount({ email: "admin@test.local" });
    const stranger = await createAccount();
    harness.authApi.seed([
      { user: `user:${admin.id}`, relation: "admin", object: "system:rriv" },
    ]);
    const drivers = await seedDrivers(owner.id);
    const ownerAuth = await authFor(harness, owner.id);
    const adminAuth = await authFor(harness, admin.id);
    const strangerAuth = await authFor(harness, stranger.id);

    const kinds = [
      {
        kind: "datalogger",
        base: "/datalogger/libraryConfig",
        body: (name: string) => ({
          name,
          dataloggerDriverId: drivers.dataloggerDriverId,
          config: { interval: 15 },
        }),
      },
      {
        kind: "system",
        base: "/configSnapshot/libraryConfig",
        body: (name: string) => ({
          name,
          dataloggerDriverId: drivers.dataloggerDriverId,
          datalogger: { interval: 15 },
          sensors: [{
            name: "ph",
            sensorDriverId: drivers.sensorDriverId,
            type: "ph",
          }],
        }),
      },
    ];

    for (const { kind, base, body } of kinds) {
      const create = async (name: string) => {
        const res = await apiFetch(server.url, base, {
          method: "POST",
          headers: ownerAuth,
          body: json(body(name)),
        });
        assertEquals(res.status, 201, `${kind}: create ${name}`);
        return (await res.json()).id as string;
      };
      const patch = (id: string, changes: unknown, headers = ownerAuth) =>
        apiFetch(server.url, `${base}/${id}`, {
          method: "PATCH",
          headers,
          body: json(changes),
        });
      const detail = async (id: string, headers: Record<string, string>) =>
        await (await apiFetch(server.url, `${base}/${id}`, { headers })).json();

      const first = await create(`${kind}-a`);
      const second = await create(`${kind}-b`);

      // Rename, describe, publish.
      const patched = await patch(first, {
        name: `${kind}-std`,
        description: "field kit",
        isPublic: true,
      });
      assertEquals(patched.status, 200, kind);
      const edited = await patched.json();
      assertEquals(
        [edited.name, edited.description, edited.isPublic],
        [`${kind}-std`, "field kit", true],
        kind,
      );

      // The detail says whose it is, without exposing the creator's id.
      const mine = await detail(first, ownerAuth);
      assertEquals(mine.isMine, true, kind);
      assert(!("creatorId" in mine), `${kind}: creatorId on owner's detail`);
      const theirs = await detail(first, strangerAuth);
      assertEquals(theirs.isMine, false, kind);
      assert(
        !("creatorId" in theirs),
        `${kind}: creatorId on stranger's detail`,
      );

      // Someone else's config; a name the owner already uses.
      assertEquals(
        (await patch(first, { name: "taken" }, strangerAuth)).status,
        404,
        kind,
      );
      assertEquals(
        (await patch(second, { name: `${kind}-std` })).status,
        409,
        kind,
      );

      // A private config marked official becomes public, and stays public.
      const marked = await apiFetch(
        server.url,
        `/admin/libraryConfig/${kind}/${second}`,
        {
          method: "PATCH",
          headers: adminAuth,
          body: json({ isOfficial: true }),
        },
      );
      assertEquals(marked.status, 200, kind);
      const official = await marked.json();
      assertEquals(
        [official.isOfficial, official.isPublic],
        [true, true],
        kind,
      );
      assertEquals(
        (await patch(second, { isPublic: false })).status,
        409,
        kind,
      );
    }
  } finally {
    await server.close();
    await harness.stop();
  }
});

Deno.test("datalogger and whole-device publishing: each object stored with its chosen driver, unknown ones refused", async () => {
  const harness = await startHarness();
  const server = await listen();
  try {
    await resetDb();
    const owner = await createAccount();
    const sensorDriver = (name: string) =>
      prisma.sensorDriver.create({
        data: { name, validation: { type: "object" }, creatorId: owner.id },
      });
    const phDriver = await sensorDriver("ph-driver");
    const tempDriver = await sensorDriver("temp-driver");
    const dlDriver = await prisma.dataloggerDriver.create({
      data: {
        name: "rriv",
        validation: { type: "object" },
        creatorId: owner.id,
      },
    });
    const auth = await authFor(harness, owner.id);
    const post = (path: string, body: unknown) =>
      apiFetch(server.url, path, {
        method: "POST",
        headers: auth,
        body: json(body),
      });
    const unknown = crypto.randomUUID();

    // Whole device, a different driver per sensor.
    const station = (
      dataloggerDriverId: string,
      ph: string | undefined,
      temp: string,
    ) => ({
      dataloggerDriverId,
      datalogger: { interval: 15 },
      sensors: [
        { name: "ph", ...(ph ? { sensorDriverId: ph } : {}), type: "ph" },
        { name: "temp", sensorDriverId: temp, type: "ds18b20" },
      ],
    });
    const created = await post("/configSnapshot/libraryConfig", {
      name: "station",
      ...station(dlDriver.id, phDriver.id, tempDriver.id),
    });
    assertEquals(created.status, 201);
    const stationId = (await created.json()).id;
    // The next version swaps the sensors' drivers.
    assertEquals(
      (await post(
        `/configSnapshot/libraryConfig/${stationId}/version`,
        station(dlDriver.id, tempDriver.id, phDriver.id),
      )).status,
      201,
    );
    // Publishing the latest version again, unchanged, is refused.
    assertEquals(
      (await post(
        `/configSnapshot/libraryConfig/${stationId}/version`,
        station(dlDriver.id, tempDriver.id, phDriver.id),
      )).status,
      409,
    );
    // The same sensors in a different order are still the same version.
    const reordered = station(dlDriver.id, tempDriver.id, phDriver.id);
    reordered.sensors.reverse();
    assertEquals(
      (await post(
        `/configSnapshot/libraryConfig/${stationId}/version`,
        reordered,
      )).status,
      409,
    );
    const versions = await prisma.systemLibraryConfigVersion.findMany({
      where: { systemLibraryConfigId: stationId },
      orderBy: { version: "asc" },
      select: {
        ConfigSnapshot: {
          select: {
            DataloggerConfig: { select: { dataloggerDriverId: true } },
            SensorConfig: {
              select: { name: true, sensorDriverId: true },
              orderBy: { name: "asc" },
            },
          },
        },
      },
    });
    const drivers = versions.map(({ ConfigSnapshot }) => ({
      datalogger: ConfigSnapshot.DataloggerConfig.map((d) =>
        d.dataloggerDriverId
      ),
      sensors: ConfigSnapshot.SensorConfig.map((s) => [
        s.name,
        s.sensorDriverId,
      ]),
    }));
    assertEquals(drivers, [
      {
        datalogger: [dlDriver.id],
        sensors: [["ph", phDriver.id], ["temp", tempDriver.id]],
      },
      {
        datalogger: [dlDriver.id],
        sensors: [["ph", tempDriver.id], ["temp", phDriver.id]],
      },
    ]);

    // Missing or unknown drivers are refused, on create and on new versions.
    const dl = await post("/datalogger/libraryConfig", {
      name: "dl-base",
      dataloggerDriverId: dlDriver.id,
      config: { interval: 15 },
    });
    assertEquals(dl.status, 201);
    const dlId = (await dl.json()).id;
    const refused: [string, unknown][] = [
      ["/datalogger/libraryConfig", { name: "dl-none", config: {} }],
      ["/datalogger/libraryConfig", {
        name: "dl-unknown",
        dataloggerDriverId: unknown,
        config: {},
      }],
      [`/datalogger/libraryConfig/${dlId}/version`, {
        dataloggerDriverId: unknown,
        config: {},
      }],
      ["/configSnapshot/libraryConfig", {
        name: "st-unknown-dl",
        ...station(unknown, phDriver.id, tempDriver.id),
      }],
      ["/configSnapshot/libraryConfig", {
        name: "st-no-sensor-driver",
        ...station(dlDriver.id, undefined, tempDriver.id),
      }],
      ["/configSnapshot/libraryConfig", {
        name: "st-unknown-sensor",
        ...station(dlDriver.id, unknown, tempDriver.id),
      }],
      [
        `/configSnapshot/libraryConfig/${stationId}/version`,
        station(dlDriver.id, phDriver.id, unknown),
      ],
    ];
    for (const [path, body] of refused) {
      assertEquals((await post(path, body)).status, 422, path);
    }
    // Nothing was written by the refused requests.
    assertEquals(await prisma.dataloggerLibraryConfig.count(), 1);
    assertEquals(
      await prisma.dataloggerLibraryConfigVersion.count({
        where: { dataloggerLibraryConfigId: dlId },
      }),
      1,
    );
    assertEquals(await prisma.systemLibraryConfig.count(), 1);
    assertEquals(versions.length, 2);
    assertEquals(
      await prisma.systemLibraryConfigVersion.count({
        where: { systemLibraryConfigId: stationId },
      }),
      2,
    );
  } finally {
    await server.close();
    await harness.stop();
  }
});
