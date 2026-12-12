import assert from "node:assert/strict";
import test from "node:test";
import { checkMetadataDocumentCallback } from "./mcp-oauth.ts";

test("a CIMD callback URL is accepted only on loopback with path /callback, and a malformed one is rejected instead of throwing", () => {
  assert.equal(checkMetadataDocumentCallback(undefined), undefined);
  assert.equal(checkMetadataDocumentCallback("http://localhost:8080/callback"), undefined);
  assert.equal(checkMetadataDocumentCallback("http://127.0.0.1/callback"), undefined);
  for (const url of ["http://[::1]/callback", "http://localhost/elsewhere", "not a url", "http://", "https://localhost/callback", "http://example.com/callback", "http://localhost.example.com/callback", "http://localhost/callback?x=1", "http://localhost/callback#frag", "http://127.0.0.2/callback"]) assert.match(checkMetadataDocumentCallback(url) ?? "", /requires oauth\.callbackUrl/, url);
});
