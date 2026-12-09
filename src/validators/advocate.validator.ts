import { z } from "zod";
import { validatePhoneValue } from "./client.validator.js";

const EMAIL_PATTERN = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const PERSON_NAME_PATTERN = /^[\p{L}][\p{L}\s.'-]*$/u;
// Mixed text allowed for enrollment numbers (letters, digits, spaces, /, -, .)
const ENROLLMENT_PATTERN = /^[a-zA-Z0-9\s/.\-]+$/;

const optionalMixedText = (maxLen: number, label: string) =>
  z
    .string()
    .trim()
    .max(maxLen, `${label} cannot exceed ${maxLen} characters.`)
    .nullable()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null));

export const createAdvocateSchema = z.object({
  name: z
    .string({ error: "Full name is required." })
    .trim()
    .min(2, "Full name must be at least 2 characters.")
    .max(100, "Full name cannot exceed 100 characters.")
    .regex(
      PERSON_NAME_PATTERN,
      "Full name can only contain letters, spaces, dots, hyphens, or apostrophes.",
    ),

  email: z
    .string({ error: "Email address is required." })
    .trim()
    .min(1, "Email address is required.")
    .max(254, "Email address cannot exceed 254 characters.")
    .regex(
      EMAIL_PATTERN,
      "Please enter a valid email address (e.g. advocate@gmail.com).",
    )
    .transform((v) => v.toLowerCase()),

  phone: z
    .string()
    .trim()
    .max(20, "Phone number cannot exceed 20 characters.")
    .nullable()
    .optional()
    .superRefine((val, ctx) => {
      if (!val) return;
      const err = validatePhoneValue(val);
      if (err) {
        ctx.addIssue({ code: "custom", message: err });
      }
    })
    .transform((v) => (v && v.length > 0 ? v : null)),

  password: z
    .string({ error: "Password is required." })
    .min(6, "Password must be at least 6 characters.")
    .max(128, "Password cannot exceed 128 characters."),

  roleId: z
    .string({ error: "Role is required." })
    .trim()
    .uuid("Please select a valid role."),

  officeId: z
    .string({ error: "Office is required." })
    .trim()
    .uuid("Please select a valid office."),

  enrollmentNo: optionalMixedText(100, "Enrollment No.").refine(
    (val) => !val || ENROLLMENT_PATTERN.test(val),
    {
      message:
        "Enrollment No. can only contain letters, numbers, spaces, /, -, or dots.",
    },
  ),

  barCouncil: optionalMixedText(255, "Bar Council").refine(
    (val) => !val || val.length >= 2,
    { message: "Bar Council must be at least 2 characters if provided." },
  ),

  designation: optionalMixedText(100, "Designation").refine(
    (val) => !val || val.length >= 2,
    { message: "Designation must be at least 2 characters if provided." },
  ),

  practiceArea: optionalMixedText(255, "Practice Area").refine(
    (val) => !val || val.length >= 2,
    { message: "Practice Area must be at least 2 characters if provided." },
  ),
});

export const updateAdvocateSchema = z.object({
  name: z
    .string({ error: "Full name is required." })
    .trim()
    .min(2, "Full name must be at least 2 characters.")
    .max(100, "Full name cannot exceed 100 characters.")
    .regex(
      PERSON_NAME_PATTERN,
      "Full name can only contain letters, spaces, dots, hyphens, or apostrophes.",
    ),

  email: z
    .string({ error: "Email address is required." })
    .trim()
    .min(1, "Email address is required.")
    .max(254, "Email address cannot exceed 254 characters.")
    .regex(
      EMAIL_PATTERN,
      "Please enter a valid email address (e.g. advocate@gmail.com).",
    )
    .transform((v) => v.toLowerCase()),

  phone: z
    .string()
    .trim()
    .max(20, "Phone number cannot exceed 20 characters.")
    .nullable()
    .optional()
    .superRefine((val, ctx) => {
      if (!val) return;
      const err = validatePhoneValue(val);
      if (err) {
        ctx.addIssue({ code: "custom", message: err });
      }
    })
    .transform((v) => (v && v.length > 0 ? v : null)),

  roleId: z
    .string()
    .trim()
    .uuid("Please select a valid role.")
    .optional(),

  officeId: z
    .string()
    .trim()
    .uuid("Please select a valid office.")
    .optional(),

  enrollmentNo: optionalMixedText(100, "Enrollment No.").refine(
    (val) => !val || ENROLLMENT_PATTERN.test(val),
    {
      message:
        "Enrollment No. can only contain letters, numbers, spaces, /, -, or dots.",
    },
  ),

  barCouncil: optionalMixedText(255, "Bar Council").refine(
    (val) => !val || val.length >= 2,
    { message: "Bar Council must be at least 2 characters if provided." },
  ),

  designation: optionalMixedText(100, "Designation").refine(
    (val) => !val || val.length >= 2,
    { message: "Designation must be at least 2 characters if provided." },
  ),

  practiceArea: optionalMixedText(255, "Practice Area").refine(
    (val) => !val || val.length >= 2,
    { message: "Practice Area must be at least 2 characters if provided." },
  ),
});

export function formatZodAdvocateError(error: z.ZodError): {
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
  const firstMessage =
    error.issues[0]?.message || "Invalid advocate form data.";
  return { message: firstMessage, errors };
}

export const assignCasesSchema = z.object({
  cases: z.array(
    z.object({
      caseId: z.uuid(),
      isPrimary: z.boolean().optional(),
    }),
  ),
});

export const reassignCasesSchema = z.object({
  fromAdvocateId: z.uuid(),
  toAdvocateId: z.uuid(),
  caseIds: z.array(z.uuid()).min(1),
});
