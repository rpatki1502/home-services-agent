import { readFileSync } from "node:fs";
import { z } from "zod";

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM, 24-hour");

export const ConfigSchema = z.object({
  business: z.object({
    name: z.string().min(1),
    note: z.string().optional(),
    timezone: z.string().min(1),
    phone: z.string().min(1),
  }),
  hours: z
    .array(
      z.object({
        days: z.array(z.number().int().min(1).max(7)).min(1), // 1 = Monday … 7 = Sunday
        open: time,
        close: time,
      }),
    )
    .min(1),
  serviceArea: z.object({ zips: z.array(z.string().regex(/^\d{5}$/)).min(1) }),
  services: z
    .array(
      z.object({
        code: z.string().regex(/^[a-z0-9-]+$/),
        name: z.string().min(1),
        minutes: z.number().int().positive(),
        priceMin: z.number().int().nonnegative(),
        priceMax: z.number().int().nonnegative(),
        skill: z.string().min(1),
      }),
    )
    .min(1),
  technicians: z.array(z.object({ name: z.string().min(1), skills: z.array(z.string()).min(1) })).min(1),
  booking: z.object({
    minLeadHours: z.number().nonnegative(),
    maxDaysAhead: z.number().int().positive(),
    slotStepMinutes: z.number().int().positive(),
  }),
  emergency: z.object({ callbackMinutes: z.number().int().positive(), afterHoursFee: z.number().nonnegative() }),
  policies: z.object({ cancellation: z.string(), payment: z.string(), warranty: z.string() }),
  handoff: z.array(z.string()),
});

export type Config = z.infer<typeof ConfigSchema>;
export type Service = Config["services"][number];

export function parseConfig(raw: unknown): Config {
  const config = ConfigSchema.parse(raw);
  for (const service of config.services) {
    if (service.priceMin > service.priceMax) {
      throw new Error(`service ${service.code}: priceMin is above priceMax`);
    }
    if (!config.technicians.some((tech) => tech.skills.includes(service.skill))) {
      throw new Error(`service ${service.code}: no technician has the skill "${service.skill}"`);
    }
  }
  return config;
}

export function loadConfig(customer = process.env.CUSTOMER ?? "northside"): Config {
  const file = new URL(`../customers/${customer}/config.json`, import.meta.url);
  return parseConfig(JSON.parse(readFileSync(file, "utf8")));
}

export function findService(config: Config, code: string): Service | undefined {
  return config.services.find((service) => service.code === code);
}
