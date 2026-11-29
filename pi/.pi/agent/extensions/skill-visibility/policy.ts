/**
 * Pure logic for the skill-visibility extension: parse the policy file and
 * mark listed skills as hidden from the model's skills catalog.
 */

export interface SkillVisibilityPolicy {
  hidden: ReadonlySet<string>;
}

export type PolicyParseResult =
  | { ok: true; policy: SkillVisibilityPolicy }
  | { ok: false; error: string };

/** Parse the JSON policy file. Unknown keys are ignored; `hidden` must be a string array. */
export function parsePolicy(raw: string): PolicyParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `invalid JSON: ${message}` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, error: "policy must be a JSON object" };
  }
  const hidden: unknown = Reflect.get(data, "hidden");
  if (!Array.isArray(hidden) || !hidden.every((n) => typeof n === "string")) {
    return { ok: false, error: '"hidden" must be an array of skill names' };
  }
  return { ok: true, policy: { hidden: new Set(hidden) } };
}

/** The fields this extension reads and writes on pi's loaded skill objects. */
export interface MutableSkill {
  name: string;
  disableModelInvocation: boolean;
}

export interface ApplyResult {
  /** Skills this call hid (were visible before). */
  hiddenNow: string[];
  /** Policy names with no loaded skill: typos or uninstalled skills. */
  unknown: string[];
}

/**
 * Set disableModelInvocation on every loaded skill the policy lists. pi leaves
 * those out of the catalog but still expands them for /skill:name.
 * Idempotent: running it every turn yields the same prompt, so the cache holds.
 */
export function applyPolicy(
  skills: readonly MutableSkill[],
  policy: SkillVisibilityPolicy,
): ApplyResult {
  const hiddenNow: string[] = [];
  const seen = new Set<string>();
  for (const skill of skills) {
    if (!policy.hidden.has(skill.name)) continue;
    seen.add(skill.name);
    if (!skill.disableModelInvocation) {
      skill.disableModelInvocation = true;
      hiddenNow.push(skill.name);
    }
  }
  const unknown = [...policy.hidden].filter((name) => !seen.has(name)).sort();
  return { hiddenNow, unknown };
}
