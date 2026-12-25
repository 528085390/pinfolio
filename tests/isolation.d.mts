export declare function isLoopbackBase(base: string): boolean
export declare function assertExternalInstance(input: {
  base: string
  health: any
  token: string | undefined
}): void
export declare function isolatedEnv(input: { dataDir: string; port: number; password: string }): Record<string, string>
