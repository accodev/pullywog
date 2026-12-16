// What pullywog lets other plugins read. lilypad hooks `track`'s `state.set` to add the PR or issue
// a plain click on a reference names to its band.
export type PullywogTrack = { repo: string; number: number; at: number }
declare module 'claude-code' {
  interface PluginState {
    pullywog: { track: PullywogTrack }
  }
}
