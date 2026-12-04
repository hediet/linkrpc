import { expect, test } from "vitest";
import { parseForwardSpec } from "./forwardSpec";

test("parses ssh-style local forward specs", () => {
	expect({
		short: parseForwardSpec("9222:127.0.0.1:41234"),
		bound: parseForwardSpec("0.0.0.0:5555:192.168.178.20:5555"),
		ipv6: parseForwardSpec("[::1]:8080:[fe80::1]:80"),
	}).toMatchInlineSnapshot(`
		{
		  "bound": {
		    "listen": {
		      "host": "0.0.0.0",
		      "port": 5555,
		    },
		    "target": {
		      "host": "192.168.178.20",
		      "port": 5555,
		    },
		  },
		  "ipv6": {
		    "listen": {
		      "host": "::1",
		      "port": 8080,
		    },
		    "target": {
		      "host": "fe80::1",
		      "port": 80,
		    },
		  },
		  "short": {
		    "listen": {
		      "host": "127.0.0.1",
		      "port": 9222,
		    },
		    "target": {
		      "host": "127.0.0.1",
		      "port": 41234,
		    },
		  },
		}
	`);
	expect(() => parseForwardSpec("9222")).toThrow(/Invalid forward spec/);
	expect(() => parseForwardSpec("9222:host:99999")).toThrow(/Invalid port/);
});
