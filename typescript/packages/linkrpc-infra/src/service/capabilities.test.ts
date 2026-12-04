import { createSeededSigningIdentity, type SignedCapability, signCapability, signedHash } from "@hediet/linkrpc";
import { describe, expect, it } from "vitest";
import { discardInvalidCapabilities, filterValidCapabilities } from "./capabilities";

const permission = {
	target: {
		serviceId: { exact: "docker/secret-store" },
		interfaceId: { prefix: "" },
		members: [{ prefix: "" }],
	},
	canInvoke: true,
};

function testPrincipal(principal: string, initial: SignedCapability[]) {
	let capabilities = [...initial];
	return {
		principal: {
			identity: { principal },
			capBag: {
				get capabilities() {
					return capabilities;
				},
				async clear() {
					capabilities = [];
				},
				async add(...caps: SignedCapability[]) {
					capabilities.push(...caps);
				},
			},
		} as never,
		get capabilities() {
			return capabilities;
		},
	};
}

function corruptSignature(cap: SignedCapability): SignedCapability {
	const signature = cap.$hubrpcSignature.capability;
	if (signature === undefined) throw new Error("test capability is not signed");
	return {
		...cap,
		$hubrpcSignature: {
			...cap.$hubrpcSignature,
			capability: {
				...signature,
				sig: `${signature.sig[0] === "A" ? "B" : "A"}${signature.sig.slice(1)}`,
			},
		},
	};
}

describe("discardInvalidCapabilities", () => {
	it("keeps a fresh, correctly signed capability for the principal", async () => {
		const issuer = await createSeededSigningIdentity({ seed: 1 });
		const holder = await createSeededSigningIdentity({ seed: 2 });
		const cap = await signCapability(
			{
				issuer: issuer.publicSigningIdentity.principal,
				audience: holder.publicSigningIdentity.principal,
				nonce: "fresh",
				permissions: [permission],
			},
			issuer,
		);
		const target = testPrincipal(holder.publicSigningIdentity.principal, [cap]);

		expect(await discardInvalidCapabilities(target.principal)).toBe(0);
		expect(target.capabilities).toEqual([cap]);
	});

	it.each([
		["expired", async (cap: SignedCapability) => ({ ...cap, expiresAtMs: 1 })],
		["bad signature", async (cap: SignedCapability) => corruptSignature(cap)],
	] as const)("discards a capability with an %s", async (_name, mutate) => {
		const issuer = await createSeededSigningIdentity({ seed: 3 });
		const holder = await createSeededSigningIdentity({ seed: 4 });
		const signed = await signCapability(
			{
				issuer: issuer.publicSigningIdentity.principal,
				audience: holder.publicSigningIdentity.principal,
				nonce: "invalid",
				permissions: [permission],
			},
			issuer,
		);
		const target = testPrincipal(holder.publicSigningIdentity.principal, [await mutate(signed)]);

		expect(await discardInvalidCapabilities(target.principal, { nowMs: 2 })).toBe(1);
		expect(target.capabilities).toEqual([]);
	});

	it("discards capabilities issued to another principal", async () => {
		const issuer = await createSeededSigningIdentity({ seed: 5 });
		const holder = await createSeededSigningIdentity({ seed: 6 });
		const other = await createSeededSigningIdentity({ seed: 7 });
		const cap = await signCapability(
			{
				issuer: issuer.publicSigningIdentity.principal,
				audience: other.publicSigningIdentity.principal,
				nonce: "wrong-audience",
				permissions: [permission],
			},
			issuer,
		);
		const target = testPrincipal(holder.publicSigningIdentity.principal, [cap]);

		expect(await discardInvalidCapabilities(target.principal)).toBe(1);
		expect(target.capabilities).toEqual([]);
	});

	it("keeps every capability in a complete, valid delegation chain", async () => {
		const root = await createSeededSigningIdentity({ seed: 8 });
		const delegate = await createSeededSigningIdentity({ seed: 9 });
		const holder = await createSeededSigningIdentity({ seed: 10 });
		const parent = await signCapability(
			{
				issuer: root.publicSigningIdentity.principal,
				audience: delegate.publicSigningIdentity.principal,
				nonce: "parent",
				permissions: [{ ...permission, canDelegate: true }],
			},
			root,
		);
		const child = await signCapability(
			{
				issuer: delegate.publicSigningIdentity.principal,
				audience: holder.publicSigningIdentity.principal,
				nonce: "child",
				parentHash: signedHash("capability", parent),
				permissions: [permission],
			},
			delegate,
		);
		const target = testPrincipal(holder.publicSigningIdentity.principal, [parent, child]);

		expect(await discardInvalidCapabilities(target.principal)).toBe(0);
		expect(target.capabilities).toEqual([parent, child]);
	});

	it("discards a child whose parent capability is missing", async () => {
		const delegate = await createSeededSigningIdentity({ seed: 11 });
		const holder = await createSeededSigningIdentity({ seed: 12 });
		const child = await signCapability(
			{
				issuer: delegate.publicSigningIdentity.principal,
				audience: holder.publicSigningIdentity.principal,
				nonce: "orphan",
				parentHash: "missing-parent",
				permissions: [permission],
			},
			delegate,
		);
		const target = testPrincipal(holder.publicSigningIdentity.principal, [child]);

		expect(await discardInvalidCapabilities(target.principal)).toBe(1);
		expect(target.capabilities).toEqual([]);
	});

	it("discards signed capabilities with malformed permissions", async () => {
		const issuer = await createSeededSigningIdentity({ seed: 13 });
		const holder = await createSeededSigningIdentity({ seed: 14 });
		const cap = await signCapability(
			{
				issuer: issuer.publicSigningIdentity.principal,
				audience: holder.publicSigningIdentity.principal,
				nonce: "malformed-permission",
				permissions: [null],
			} as never,
			issuer,
		);
		const target = testPrincipal(holder.publicSigningIdentity.principal, [cap]);

		expect(await discardInvalidCapabilities(target.principal)).toBe(1);
		expect(target.capabilities).toEqual([]);
	});

	it("deduplicates identical signed capabilities", async () => {
		const issuer = await createSeededSigningIdentity({ seed: 15 });
		const holder = await createSeededSigningIdentity({ seed: 16 });
		const cap = await signCapability(
			{
				issuer: issuer.publicSigningIdentity.principal,
				audience: holder.publicSigningIdentity.principal,
				nonce: "duplicate",
				permissions: [permission],
			},
			issuer,
		);

		const result = await filterValidCapabilities(
			[cap, structuredClone(cap)],
			holder.publicSigningIdentity.principal,
		);

		expect(result).toEqual({ capabilities: [cap], discarded: 1 });
	});
});
