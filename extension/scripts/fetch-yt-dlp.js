// Build step: download the extra platform binaries into bin/ and verify each against a pinned SHA-256.
// Runs on the packer's machine only; colleagues get the binaries inside the .mcpb.
//   bin/yt-dlp                macOS (universal)    from the release's official SHA2-256SUMS
//   bin/yt-dlp.exe            Windows x64          from the release's official SHA2-256SUMS
//   bin/ffmpeg-win32-x64.exe  Windows x64          ffmpeg-static b6.1.1 (pinned at first download)
//   bin/ffmpeg-darwin-x64     Intel Macs           ffmpeg-static b6.1.1 (pinned at first download)
// Apple Silicon Macs use the ffmpeg that ffmpeg-static installs in node_modules.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin");
const YT = "https://github.com/yt-dlp/yt-dlp/releases/download/2026.10.26";
const FF = "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1";
const FILES = [
  { out: "yt-dlp", url: `${YT}/yt-dlp_macos`, sha: "0f922c15ccc0b83eefa1c8bc9104e434318c4bf16e408e1ee93b7745a6efe0aa" },
  { out: "yt-dlp.exe", url: `${YT}/yt-dlp.exe`, sha: "f5389d3698ecde4ef06f4e6b1ce0294fe9ac1396228c8990b8d3416d6d177a7d" },
  { out: "ffmpeg-win32-x64.exe", url: `${FF}/ffmpeg-win32-x64.gz`, sha: "8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77", gz: true },
  { out: "ffmpeg-darwin-x64", url: `${FF}/ffmpeg-darwin-x64.gz`, sha: "929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106", gz: true },
];
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
mkdirSync(BIN, { recursive: true });

for (const f of FILES) {
  const out = join(BIN, f.out), stamp = out + ".sha256";
  if (existsSync(out) && existsSync(stamp) && readFileSync(stamp, "utf8") === f.sha) { console.log(`${f.out}: present`); continue; }
  const res = await fetch(f.url);
  if (!res.ok) throw new Error(`${f.out}: download failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (sha(buf) !== f.sha) throw new Error(`${f.out}: checksum mismatch - refusing to bundle it`);
  writeFileSync(out, f.gz ? gunzipSync(buf) : buf);
  chmodSync(out, 0o755);
  writeFileSync(stamp, f.sha);
  console.log(`${f.out}: downloaded and verified`);
}
