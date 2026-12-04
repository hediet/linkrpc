import type { Permission, PrincipalWithStore } from "@hediet/linkrpc";
import { describe, expect, it, vi } from "vitest";
import { ManifestController } from "./manifestController";

const permission: Permission = {
	target: {
		serviceId: { prefix: "" },
		interfaceId: { exact: "hubrpc.test" },
		members: [{ exact: "call" }],
	},
	canInvoke: true,
};

function capability(grantedPermission: Permission) {
	return {
		issuer: "admin",
		audience: "id:key:test",
		nonce: crypto.randomUUID(),
		permissions: [grantedPermission],
	};
}

function createController(): ManifestController {
	const capabilities: ReturnType<typeof capability>[] = [];
	const principal = {
		identity: { principal: "id:key:test" },
		capBag: {
			capabilities,
			add: vi.fn(async (...newCapabilities: ReturnType<typeof capability>[]) => {
				capabilities.push(...newCapabilities);
			}),
		},
	} as unknown as PrincipalWithStore;
	return new ManifestController(principal);
}

describe("ManifestController direct access", () => {
	it("publishes a direct request and resolves when the matching grant arrives", async () => {
		const controller = createController();
		const granted = controller.declareDirect(
			{ name: "Gateway", purpose: "Relay connections" },
			"gateway-targets",
			[permission],
			"persistent",
		);

		expect(controller.getDesired()).toMatchObject({
			requested: {
				"gateway-targets": {
					kind: "direct",
					consumer: {
						name: "Gateway",
						principal: "id:key:test",
						purpose: "Relay connections",
					},
					permissions: [permission],
					duration: "persistent",
				},
			},
		});

		await controller.setCurrent({
			patches: [
				{
					op: "set",
					path: "/current/gateway-targets",
					value: {
						status: "granted",
						granted: { kind: "direct", capabilities: [capability(permission)] },
					},
				},
			],
		});
		await expect(granted).resolves.toBeUndefined();
	});

	it("does not resolve a discover request with a direct grant", async () => {
		const controller = createController();
		let resolved = false;
		void controller
			.declareDiscover(
				{ name: "Consumer", purpose: "Test" },
				{
					target: {
						interfaces: [{ id: "hubrpc.test" }],
						members: [{ interfaceId: "hubrpc.test", member: "call" }],
					},
				},
			)
			.then(() => {
				resolved = true;
			});

		await controller.setCurrent({
			patches: [
				{
					op: "set",
					path: "/current/target",
					value: { status: "granted", granted: { kind: "direct", capabilities: [] } },
				},
			],
		});
		await Promise.resolve();
		expect(resolved).toBe(false);
	});

	it("waits for a discover grant that authorizes the requested members", async () => {
		const controller = createController();
		let resolved = false;
		const granted = controller
			.declareDiscover(
				{ name: "Consumer", purpose: "Test" },
				{
					backend: {
						interfaces: [{ id: "artifact-gate-worker", hash: "worker-hash" }],
						members: [{ interfaceId: "artifact-gate-worker", member: "claim" }],
					},
				},
				"persistent",
			)
			.then(() => {
				resolved = true;
			});

		await controller.setCurrent({
			patches: [
				{
					op: "set",
					path: "/current/backend",
					value: {
						status: "granted",
						granted: {
							kind: "discover",
							serviceId: "artifact-gate/backend",
							satisfiedInterfaces: ["artifact-gate-worker"],
							capabilities: [capability(permission)],
						},
					},
				},
			],
		});
		await Promise.resolve();
		expect(resolved).toBe(false);

		await controller.setCurrent({
			patches: [
				{
					op: "set",
					path: "/current/backend",
					value: {
						status: "granted",
						granted: {
							kind: "discover",
							serviceId: "artifact-gate/backend",
							satisfiedInterfaces: ["artifact-gate-worker"],
							capabilities: [
								capability({
									target: {
										serviceId: { exact: "artifact-gate/backend" },
										interfaceId: { exact: "artifact-gate-worker" },
										interfaceHash: "worker-hash",
										members: [{ exact: "claim" }],
									},
									canInvoke: true,
								}),
							],
						},
					},
				},
			],
		});
		await granted;
		expect(resolved).toBe(true);
	});

	it("keeps a grant for a different audience pending", async () => {
		const controller = createController();
		let resolved = false;
		void controller
			.declareDiscover(
				{ name: "ArtifactGate ingestion worker", purpose: "Discover artifacts" },
				{
					backend: {
						interfaces: [{ id: "artifact-gate-ingestion-worker", hash: "worker-hash" }],
						members: [{ interfaceId: "artifact-gate-ingestion-worker", member: "scanJobsClaim" }],
					},
				},
				"persistent",
			)
			.then(() => {
				resolved = true;
			});

		await controller.setCurrent({
			patches: [
				{
					op: "set",
					path: "/current/backend",
					value: {
						status: "granted",
						granted: {
							kind: "discover",
							serviceId: "de.hediet/cloud/ext/artifact-gate/backend",
							satisfiedInterfaces: ["artifact-gate-ingestion-worker"],
							capabilities: [
								{
									...capability({
										target: {
											serviceId: { exact: "de.hediet/cloud/ext/artifact-gate/backend" },
											interfaceId: { exact: "artifact-gate-ingestion-worker" },
											interfaceHash: "worker-hash",
											members: [{ exact: "scanJobsClaim" }],
										},
										canInvoke: true,
									}),
									audience: "id:key:different-worker",
								},
							],
						},
					},
				},
			],
		});
		await Promise.resolve();

		expect(resolved).toBe(false);
		expect(controller.getCurrent().current).toEqual({});
		expect(controller.getDesired().requested.backend).toBeDefined();
	});
});
