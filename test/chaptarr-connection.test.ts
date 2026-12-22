import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "shelfhelp-test-"));
const { Chaptarr, ChaptarrConnectionError, chaptarrProblem, pageProblem } = await import("../server/lib/chaptarr.ts");
const { saveSettings } = await import("../server/lib/settings.ts");

const REFUSED = "<!DOCTYPE HTML><HTML><BODY><h2>Bad Request - Invalid Hostname</h2></BODY></HTML>";
let answer: { code: number; body: string } = { code: 200, body: "{}" };
const server = http.createServer((_req, res) => {
  res.writeHead(answer.code);
  res.end(answer.body);
});
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  saveSettings({ chaptarrUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, chaptarrApiKey: "k" });
});
after(() => server.close());

test("an Allowed Hosts refusal says which address to add", () => {
  assert.match(pageProblem(REFUSED, 400, "http://chaptarr.example:8789") ?? "", /add chaptarr\.example to Allowed Hosts/);
  assert.equal(pageProblem('{"message":"x"}', 400, "http://chaptarr.example"), null);
});

test("a refused connection is remembered until Chaptarr answers again", async () => {
  answer = { code: 400, body: REFUSED };
  await assert.rejects(new Chaptarr().rootFolders(), ChaptarrConnectionError);
  assert.match(chaptarrProblem()?.message ?? "", /Allowed Hosts/);
  answer = { code: 200, body: "{}" };
  assert.equal(await new Chaptarr().check(), true);
  assert.equal(chaptarrProblem(), null);
});

test("Chaptarr's own errors aren't connection problems", async () => {
  answer = { code: 503, body: JSON.stringify({ message: "Metadata for hc:1 is not ready" }) };
  await assert.rejects(new Chaptarr().lookup("hc:1"), (err) => !(err instanceof ChaptarrConnectionError) && /not ready/.test((err as Error).message));
  assert.equal(chaptarrProblem(), null);
  answer = { code: 502, body: "Bad gateway" };
  await assert.rejects(new Chaptarr().lookup("hc:1"), ChaptarrConnectionError);
  assert.match(chaptarrProblem()?.message ?? "", /answered 502/);
});

test("testing an address in Settings, or changing it, doesn't carry the problem over", async () => {
  answer = { code: 200, body: "{}" };
  await new Chaptarr().check();
  await assert.rejects(new Chaptarr("http://127.0.0.1:1", "k").status(), ChaptarrConnectionError);
  assert.equal(chaptarrProblem(), null);
  answer = { code: 401, body: "" };
  assert.equal(await new Chaptarr().check(), false);
  assert.ok(chaptarrProblem());
  saveSettings({ chaptarrApiKey: "k2" });
  assert.equal(chaptarrProblem(), null);
});
