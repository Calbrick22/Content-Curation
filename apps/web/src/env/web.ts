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

	// AI draft (server only). The Anthropic SDK reads ANTHROPIC_API_KEY itself;
	// without it, and without the passcode, the AI routes answer 503 and the
	// app builds a simple draft in code instead.
	ANTHROPIC_API_KEY: z.string().min(1).optional(),
	// Shared secret in front of the AI routes: this is a public URL holding
	// the API key. Entered once per device, then kept in an httpOnly cookie.
	DAILY_CUT_PASSCODE: z.string().min(8).optional(),
	// Model calls allowed per UTC day across all devices (counted per server
	// instance; see DECISIONS.md).
	DAILY_CUT_AI_DAILY_CAP: z.coerce.number().int().positive().default(150),
});

export type WebEnv = z.infer<typeof webEnvSchema>;

export const webEnv = webEnvSchema.parse(process.env);
