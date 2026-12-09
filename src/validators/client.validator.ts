import { z } from "zod";

const EMAIL_PATTERN = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const PERSON_NAME_PATTERN = /^[\p{L}][\p{L}\s.'-]*$/u;
const PHONE_CHARS_PATTERN = /^[+]?[\d\s()-]+$/;

export function validatePhoneValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.length > 20 || !PHONE_CHARS_PATTERN.test(trimmed)) {
    return "Please enter a valid 10-digit mobile number (e.g. 9876543210).";
  }

  const digitsOnly = trimmed.replace(/\D/g, "");

  // Accept 10-digit mobile number (e.g. 9876543210) or +91 / 91 prefixed 10-digit number (e.g. +91 98765 43210)
  if (digitsOnly.length === 10) {
    if (!/^[6-9]\d{9}$/.test(digitsOnly)) {
      return "Please enter a valid 10-digit mobile number (e.g. 9876543210).";
    }
    return null;
  }

  if (digitsOnly.length === 12 && digitsOnly.startsWith("91")) {
    const local = digitsOnly.slice(2);
    if (!/^[6-9]\d{9}$/.test(local)) {
      return "Please enter a valid 10-digit mobile number (e.g. +91 98765 43210).";
    }
    return null;
  }

  return "Please enter a valid 10-digit mobile number (e.g. 9876543210).";
}

// Proper Zod v4 optional+nullable string helper (missing key, undefined, null, or "" all pass cleanly)
const optionalString = (maxLen: number, label: string) =>
  z
    .string()
    .trim()
    .max(maxLen, `${label} cannot exceed ${maxLen} characters.`)
    .nullable()
    .optional();

export const createClientSchema = z.object({
  officeId: z
    .string()
    .trim()
    .refine(
      (val) =>
        val === "" ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          val,
        ),
      { message: "Invalid office ID." },
    )
    .nullable()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),

  email: z
    .string({ error: "Email address is required." })
    .trim()
    .min(1, "Email address is required.")
    .max(254, "Email address cannot exceed 254 characters.")
    .regex(
      EMAIL_PATTERN,
      "Please enter a valid email address (e.g. client@gmail.com).",
    )
    .transform((v) => v.toLowerCase()),

  firstName: z
    .string({ error: "First name is required." })
    .trim()
    .min(2, "First name must be at least 2 characters.")
    .max(100, "First name cannot exceed 100 characters.")
    .regex(
      PERSON_NAME_PATTERN,
      "First name can only contain letters, spaces, dots, hyphens, or apostrophes.",
    ),

  lastName: optionalString(100, "Last name").refine(
    (val) => !val || PERSON_NAME_PATTERN.test(val),
    {
      message:
        "Last name can only contain letters, spaces, dots, hyphens, or apostrophes.",
    },
  ),

  phone: optionalString(20, "Phone number").superRefine((val, ctx) => {
    if (!val) return;
    const err = validatePhoneValue(val);
    if (err) {
      ctx.addIssue({ code: "custom", message: err });
    }
  }),

  companyName: optionalString(255, "Company name").refine(
    (val) => !val || val.length >= 2,
    { message: "Company name must be at least 2 characters if provided." },
  ),

  address: optionalString(500, "Address"),
  state: optionalString(100, "State"),
  city: optionalString(100, "City"),
  country: optionalString(100, "Country"),
  notes: optionalString(2000, "Notes"),
  password: optionalString(128, "Password").refine(
    (val) => !val || val.length >= 6,
    { message: "Password must be at least 6 characters if provided." },
  ),
});

export const updateClientSchema = z.object({
  officeId: z
    .string()
    .trim()
    .refine(
      (val) =>
        val === "" ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          val,
        ),
      { message: "Invalid office ID." },
    )
    .nullable()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),

  email: z.string().trim().nullable().optional(),

  firstName: z
    .string({ error: "First name is required." })
    .trim()
    .min(2, "First name must be at least 2 characters.")
    .max(100, "First name cannot exceed 100 characters.")
    .regex(
      PERSON_NAME_PATTERN,
      "First name can only contain letters, spaces, dots, hyphens, or apostrophes.",
    )
    .optional(),

  lastName: optionalString(100, "Last name").refine(
    (val) => !val || PERSON_NAME_PATTERN.test(val),
    {
      message:
        "Last name can only contain letters, spaces, dots, hyphens, or apostrophes.",
    },
  ),

  phone: optionalString(20, "Phone number").superRefine((val, ctx) => {
    if (!val) return;
    const err = validatePhoneValue(val);
    if (err) {
      ctx.addIssue({ code: "custom", message: err });
    }
  }),

  companyName: optionalString(255, "Company name").refine(
    (val) => !val || val.length >= 2,
    { message: "Company name must be at least 2 characters if provided." },
  ),

  address: optionalString(500, "Address"),
  state: optionalString(100, "State"),
  city: optionalString(100, "City"),
  country: optionalString(100, "Country"),
  notes: optionalString(2000, "Notes"),
  status: z.enum(["active", "inactive"]).optional(),
});

export function formatZodClientError(error: z.ZodError): {
  message: string;
  errors: Record<string, string>;
} {
  const errors: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.join(".") || "form";
    if (!errors[key]) {
      errors[key] = issue.message;
    }
  }
  const firstMessage = error.issues[0]?.message || "Invalid client form data.";
  return { message: firstMessage, errors };
}
