/** The entry of `dist/cli.js`: the command line, and the sign-in the Accounts page drives. */
export { main } from "./cli.ts";
export { answerLogin, cancelLogin, loginState, startLogin } from "./web-login.ts";
/**
 * For `@narumitw/pi-accounts`' own OAuth flow, which loads the built-in providers through a variable
 * import the bundler cannot follow. `build.mjs` points that specifier at this file.
 */
export { builtinProviders } from "@earendil-works/pi-ai/providers/all";
