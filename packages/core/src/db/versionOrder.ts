/** Orders versions by their numeric prefix, so `1000_x` follows `999_y`. */
export function byVersionNumber(left: string, right: string): number {
  return Number.parseInt(left, 10) - Number.parseInt(right, 10) || (left < right ? -1 : Number(left > right));
}
