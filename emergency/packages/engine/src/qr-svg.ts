import { encode } from "uqr";

/** A QR code as one SVG path over a `size`×`size` grid (one unit per
 * module, two modules of quiet zone): uqr's module matrix, no network, no
 * markup from the library. One horizontal run per stretch of dark modules
 * keeps the path short. */
export function qrSvgPath(value: string): { size: number; path: string } {
  const qr = encode(value, { ecc: "M", border: 2 });
  let path = "";
  qr.data.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      let end = x;
      while (end + 1 < row.length && row[end + 1]) end++;
      const width = end - x + 1;
      path += `M${x} ${y}h${width}v1h-${width}z`;
      x = end;
    }
  });
  return { size: qr.size, path };
}
