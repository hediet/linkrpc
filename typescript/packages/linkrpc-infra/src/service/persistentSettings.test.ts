import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { InMemoryKeyValueStorage, PersistentSettings } from "./keyValueStorage";

const schema = z.strictObject({ maxFrameBytes: z.number().int().positive() });

describe("PersistentSettings", () => {
	it("uses defaults only when absent and restores persisted settings", async () => {
		const storage = new InMemoryKeyValueStorage();
		const first = await PersistentSettings.load(storage, "instance/limits", schema, { maxFrameBytes: 200 });
		expect(first.get()).toMatchInlineSnapshot(`
			{
			  "maxFrameBytes": 200,
			}
		`);
		await first.set({ maxFrameBytes: 300 });
		const restored = await PersistentSettings.load(storage, "instance/limits", schema, { maxFrameBytes: 100 });
		expect(restored.get()).toEqual({ maxFrameBytes: 300 });
		expect((await PersistentSettings.load(storage, "other/limits", schema, { maxFrameBytes: 400 })).get()).toEqual({
			maxFrameBytes: 400,
		});
		await storage.set("instance/limits", null);
		await expect(
			PersistentSettings.load(storage, "instance/limits", schema, { maxFrameBytes: 100 }),
		).rejects.toThrow();
	});

	it("publishes only persisted writes and recovers after a failed write", async () => {
		const storage = new InMemoryKeyValueStorage();
		const settings = await PersistentSettings.load(storage, "limits", schema, { maxFrameBytes: 200 });
		vi.spyOn(storage, "set").mockRejectedValueOnce(new Error("storage unavailable"));
		await expect(settings.set({ maxFrameBytes: 300 })).rejects.toThrow("storage unavailable");
		expect(settings.get()).toEqual({ maxFrameBytes: 200 });
		await Promise.all([settings.set({ maxFrameBytes: 400 }), settings.set({ maxFrameBytes: 500 })]);
		expect(settings.get()).toEqual({ maxFrameBytes: 500 });
		expect(await storage.get("limits")).toEqual({ maxFrameBytes: 500 });
		expect(() => settings.set({ maxFrameBytes: 0 })).toThrow();
		const snapshot = settings.get();
		snapshot.maxFrameBytes = 1;
		expect(settings.get()).toEqual({ maxFrameBytes: 500 });
	});
});
