import { expect, test } from "bun:test";
import { createDirectAdapter } from "../src/direct-adapter.ts";

test("direct updates reject remote targets until hostname verification is established", () => {
  expect(() => createDirectAdapter({ endpoint: "https://example.invalid", token: "synthetic", projectDir: "." }))
    .toThrow("limited to literal loopback HTTP");
  expect(() => createDirectAdapter({ endpoint: "http://192.0.2.1", token: "synthetic", projectDir: "." }))
    .toThrow("limited to literal loopback HTTP");
  for (const endpoint of ["http://127.1:12345", "http://2130706433:12345", "http://localhost:12345", "http://127.0.0.1/path/.." ]) {
    expect(() => createDirectAdapter({ endpoint, token: "synthetic", projectDir: "." }))
      .toThrow("limited to literal loopback HTTP");
  }
  for (const endpoint of ["http://127.0.0.1:12345", "http://[::1]:12345"]) {
    expect(() => createDirectAdapter({ endpoint, token: "synthetic", projectDir: "." })).not.toThrow();
  }
  expect(() => createDirectAdapter({ endpoint: "http://127.0.0.1:12345", token: "synthetic",
    projectDir: ".", beforeEffect: "not-a-function" as never })).toThrow("Invalid source and tool currentness check");
  let conversions = 0;
  const coercing = { toString() { return ++conversions === 1 ? "http://192.0.2.1:12345" : "http://127.0.0.1:12345"; } };
  expect(() => createDirectAdapter({ endpoint: coercing as unknown as string, token: "synthetic", projectDir: "." }))
    .toThrow("Invalid direct target endpoint");
  expect(conversions).toBe(0);
});
