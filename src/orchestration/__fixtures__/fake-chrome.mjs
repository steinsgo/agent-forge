// A stand-in for a headless Chrome in tests: `--screenshot=<file>` gets a PNG of `--window-size`, drawn
// from nothing — it only checks that the page shows one SVG through an <img>. FAKE_CHROME_MODE: "fail"
// (exit 1, a message on stderr), "hang" (never ends), "nothing" (exit 0 without a file).
// FAKE_CHROME_LOG: a file to append its arguments to (one JSON line per run, with whether it saw a key).
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const args = process.argv.slice(2);
if (process.env.FAKE_CHROME_LOG) appendFileSync(process.env.FAKE_CHROME_LOG, `${JSON.stringify({ args, secret: "ANTHROPIC_API_KEY" in process.env })}\n`);
const mode = process.env.FAKE_CHROME_MODE ?? "";
if (mode === "fail") {
  process.stderr.write("[1:1:ERROR:component_updater.cc] noise\nfake chrome: cannot open display\n");
  process.exit(1);
}
if (mode === "hang") setInterval(() => {}, 1000);
else {
  const value = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const page = readFileSync(fileURLToPath(args[args.length - 1]), "utf8");
  if (!/<img src="data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+"/.test(page) || /<script/i.test(page)) {
    process.stderr.write("fake chrome: not a page with one SVG image\n");
    process.exit(2);
  }
  if (mode !== "nothing") {
    const [w, h] = (value("window-size") ?? "1,1").split(",").map(Number);
    const chunk = (type, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(body));
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    const rows = Buffer.alloc(h * (1 + w * 4)); // filter byte 0 and transparent pixels
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
    writeFileSync(value("screenshot"), png);
    process.stderr.write(`${png.length} bytes written to file ${value("screenshot")}\n`);
  }
}
