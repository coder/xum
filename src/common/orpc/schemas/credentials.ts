import { z } from "zod";
import { ResultSchema } from "./result";

export const CredentialStatusSchema = z.object({
  /** The setting: "file" keeps credentials in the config files, also where the keychain works. */
  storage: z.enum(["keychain", "file"]),
  protection: z.discriminatedUnion("state", [
    z.object({ state: z.literal("protected") }),
    z.object({ state: z.literal("unprotected"), reason: z.string() }),
  ]),
  /** Credentials that stay in a file although the rest is protected. */
  kept: z.array(z.object({ provider: z.string(), field: z.string(), reason: z.string() })),
  /** Names of old copies of the credential files in the Xum home that still hold secrets. */
  leftovers: z.array(z.string()),
});
export type CredentialStatus = z.infer<typeof CredentialStatusSchema>;

export const credentials = {
  status: { input: z.void(), output: CredentialStatusSchema },
  /** "file" moves every credential back to the config files, after a confirmation on the Mac. */
  setStorage: {
    input: z.object({ storage: z.enum(["keychain", "file"]) }),
    output: ResultSchema(CredentialStatusSchema, z.string()),
  },
};
