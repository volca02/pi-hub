// Minimal ambient declarations so `npx tsc --noEmit` can check the bun tests
// without pulling in the full bun-types package.
declare module "bun:test" {
  export function test(name: string, fn: () => void | Promise<void>): void;
  export function describe(name: string, fn: () => void): void;
  export function expect(actual: any): any;
}
