import { esc } from "./ui";

export type ClassifiedRecipient = { recipientPurpose?: string | null; sessionLabel?: string | null; ambiguousRecipient?: boolean };
export type NamedRecipient = ClassifiedRecipient & { name: string };
export type OwnedRecipient = NamedRecipient & { id: string; active: boolean; parentActorId?: string | null };

export function recipientName(recipient: NamedRecipient) {
  return recipient.sessionLabel ? recipient.name + " · " + recipient.sessionLabel : recipient.name;
}

export function recipientChoice(recipient: NamedRecipient) {
  return recipientName(recipient) + (recipient.ambiguousRecipient ? " · needs a distinct label" : "");
}

export function sessionLabelField(current?: string | null, required = false) {
  return `<label>Session label${required ? "" : " (optional)"}<input name="sessionLabel" type="text" maxlength="80" value="${esc(current ?? "")}" placeholder="For example, Route check"${required ? " required" : ""}></label>`;
}

export function parentField(agents: OwnedRecipient[], current?: string | null, self?: string, currentName?: string) {
  const choices = agents.filter(a => a.recipientPurpose === "standing_agent" && a.id !== self && (a.active || a.id === current));
  const options = choices.map(a => `<option value="${esc(a.id)}"${a.id === current ? " selected" : a.ambiguousRecipient ? " disabled" : ""}>${esc(recipientChoice(a))}</option>`).join("");
  const retained = current && !choices.some(a => a.id === current) ? `<option value="${esc(current)}" selected>${esc(currentName ?? "Current standing agent")}</option>` : "";
  return options || retained ? `<label>Standing agent for this work session (optional)<select name="parentActorId"><option value="">None</option>${retained}${options}</select></label>` : "";
}

const categories = [
  { value: "standing_agent", title: "Standing agents", label: "Standing agent" },
  { value: "work_session", title: "Work sessions", label: "Work session" },
] as const;

export function recipientLabel(recipient: ClassifiedRecipient) {
  return categories.find(category => category.value === recipient.recipientPurpose)?.label ?? "Agent";
}

export function groupedRecipients<T extends ClassifiedRecipient>(items: T[], row: (item: T) => string) {
  return [...categories, { value: null, title: "Other agents" }].map(category => {
    const matches = items.filter(item => (item.recipientPurpose ?? null) === category.value);
    return matches.length ? `<h3>${category.title}</h3>${matches.map(row).join("")}` : "";
  }).join("");
}

export function purposeField(label: string, current?: string | null) {
  const options = categories.map(({ value, label }) => `<option value="${value}"${current === value ? " selected" : ""}>${label}</option>`).join("");
  return `<label>${label}<select name="recipientPurpose"><option value="">Choose a purpose</option>${options}</select></label><p class="hint"><b>Standing agent</b> · a recurring role with its own address. <b>Work session</b> · a particular task with its own address.</p>`;
}
