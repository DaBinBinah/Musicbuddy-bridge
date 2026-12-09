import { createMusicbuddyProviderHooks } from "./src/provider.mjs"

export const MusicbuddyBridgePlugin = async (input = {}, options = {}) => {
  return createMusicbuddyProviderHooks(input, options)
}
