import { z } from "zod";

// Daily Cut is a single-user app. The editor stores projects and media on the
// device, so nothing here is required to run it. Optional keys switch on extra
// features; leave them unset to run without them.
const webEnvSchema = z.object({
	// Node
	NODE_ENV: z.enum(["development", "production", "test"]),
	ANALYZE: z.string().optional(),
	NEXT_RUNTIME: z.enum(["nodejs", "edge"]).optional(),

	// Public
	NEXT_PUBLIC_SITE_URL: z.url().default("http://localhost:3000"),

	// Server (optional)
	// Freesound sound-effect search in the editor's Sounds panel.
	FREESOUND_API_KEY: z.string().min(1).optional(),
});

export type WebEnv = z.infer<typeof webEnvSchema>;

export const webEnv = webEnvSchema.parse(process.env);
