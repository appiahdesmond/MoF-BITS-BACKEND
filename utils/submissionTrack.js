// Shared pieces for tracking submissions across modules (My Submissions, Track Submission):
// role names, the officers who can act at a stage, when a record entered its current status,
// and the stage list of a module's workflow. Everything is derived from the records and the
// workflow audit trail; nothing is invented when a timestamp or officer is missing.
import User from "../models/users.js";
import { UserDadAssignment } from "../models/workflow.model.js";
import { permissionsForRole } from "./permissions.js";

export const ROLE_NAME = {
  data_entry: "DAD Data Entry Officer",
  reviewer: "DAD Reviewer",
  approver: "DAD Approver",
  pcmed_reviewer: "PCMED Review Officer",
  pcmed_approver: "PCMED Unit Head",
  pcmed_director: "Director, PCMED",
  minister: "Hon. Minister",
  deputy_minister: "Hon. Deputy Minister",
  chief_director: "Chief Director",
  admin: "Administrator",
};

/**
 * Every user with their role's permissions and DAD scope, loaded once per request.
 * eligible(): active officers (not administrators) whose role holds a permission and whose
 * scope covers the DAD (organization null: any scope, e.g. PCMED-wide work).
 */
export async function officerDirectory() {
  const [users, assignments] = await Promise.all([
    User.findAll({ attributes: ["id", "name", "username", "role", "organization", "data_scope", "status"] }),
    UserDadAssignment.findAll({ attributes: ["user_id", "organization"] }),
  ]);
  const assigned = new Map();
  for (const a of assignments) (assigned.get(a.user_id) ?? assigned.set(a.user_id, []).get(a.user_id)).push(a.organization);
  const perms = {};
  for (const role of new Set(users.map((u) => u.role))) perms[role] = await permissionsForRole(role);
  const byId = new Map(users.map((u) => [u.id, u]));
  const covers = (u, organization) => {
    if (!organization || u.role === "admin" || u.data_scope === "all") return true;
    if (u.data_scope === "assigned") return (assigned.get(u.id) ?? []).includes(organization);
    return u.organization === organization;
  };
  return {
    roleName: (id) => {
      const u = byId.get(id);
      return u ? (ROLE_NAME[u.role] ?? u.role) : null;
    },
    eligible(permission, organization, exclude = []) {
      return users
        .filter((u) => u.status === "active" && u.role !== "admin" && perms[u.role]?.[permission] && covers(u, organization) && !exclude.includes(u.id))
        .map((u) => ({ id: u.id, name: u.name, username: u.username, role: ROLE_NAME[u.role] ?? u.role }));
    },
    /** Names of the roles (other than administrator) that hold a permission. */
    rolesWith(permission) {
      return Object.keys(perms)
        .filter((r) => r !== "admin" && perms[r][permission])
        .map((r) => ROLE_NAME[r] ?? r);
    },
  };
}

/** When a record last moved into a status (status changes only; amendments and observations keep the status). */
export function enteredAt(events, status) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e.to === status && e.from !== e.to) return e.at;
  }
  return null;
}

/** The stage that holds a status. */
export const stageOf = (def, status) => def.stages.find((s) => Object.hasOwn(s.statuses, status));

/**
 * Stage list for the tracker: completed (green), current (blue), returned (amber, the stage that
 * returned it) and not yet reached (grey). Completions come from the current review round; after
 * a return, stages completed earlier in the round keep their officer and time but repeat after
 * resubmission.
 */
export function buildStages(def, r, events, dir, stageSince) {
  const lastSubmit = [...events].reverse().find((e) => e.action === "submit");
  const round = lastSubmit ? events.slice(events.indexOf(lastSubmit)) : [];
  const final = r.status === def.final;
  const current = final ? null : stageOf(def, r.status);
  const currentIndex = final ? def.stages.length : def.stages.indexOf(current);
  const returnedKey = r.status === "Returned" ? stageOf(def, r.returned_stage)?.key : null;
  return def.stages.map((s, i) => {
    const doneBy = round.filter((e) => s.done.includes(e.action)).pop();
    let state = i < currentIndex ? "completed" : i === currentIndex ? "current" : "pending";
    if (r.status === "Returned") state = s.key === "entry" ? "current" : s.key === returnedKey ? "returned" : "pending";
    const roles = dir.rolesWith(s.permission);
    const out = { key: s.key, label: s.label, role: roles.length ? roles.join(" / ") : s.role, state, stateLabel: null, by: null, at: null };
    if (state === "completed") Object.assign(out, { stateLabel: "Completed", by: doneBy?.actor ?? null, at: doneBy?.at ?? null });
    else if (state === "returned") Object.assign(out, { stateLabel: "Returned for revision", by: r.returned_by ?? null, at: r.returned_at ?? null });
    else if (state === "current") {
      const holder = s.holder?.(r);
      Object.assign(out, { stateLabel: s.statuses[r.status] ?? "In progress", by: holder?.name ?? null, at: stageSince });
    } else if (r.status === "Returned" && doneBy) Object.assign(out, { stateLabel: "Completed before the return · repeats after resubmission", by: doneBy.actor, at: doneBy.at });
    else out.stateLabel = "Not yet reached";
    return out;
  });
}

/**
 * Who holds the submission now. A named officer when the record says who (the Reviewer who
 * opened it, the preparer of a returned submission) or when only one officer can act;
 * otherwise "Awaiting Assignment" with the role and the officers who may pick it up.
 */
export function responsibleFor(def, r, dir) {
  if (r.status === def.final) return { assigned: false, name: null, role: null, officers: [], completed: true };
  const stage = stageOf(def, r.status);
  const roles = dir.rolesWith(stage.permission);
  const role = roles.length ? roles.join(" / ") : stage.role;
  if (r.status === "Returned" && r.submitted_by) return { assigned: true, name: r.submitted_by, role: dir.roleName(r.submitted_by_id) ?? role, officers: [] };
  const holder = stage.holder?.(r);
  if (holder?.name) return { assigned: true, name: holder.name, role: dir.roleName(holder.id) ?? role, officers: [] };
  const officers = dir.eligible(stage.permission, def.scoped ? r.organization : null, (stage.exclude?.(r) ?? []).filter(Boolean));
  if (officers.length === 1) return { assigned: true, name: officers[0].name, role: officers[0].role, officers };
  return { assigned: false, name: null, role, officers };
}

/** True when the signed-in user is the one to act next (permission, segregation of duties, holder). */
export function actionRequired(def, r, user, perms) {
  if (r.status === def.final || r.status === "Draft") return false;
  const stage = stageOf(def, r.status);
  if (!stage || !perms[stage.permission]) return false;
  if (r.status === "Returned") return Boolean(perms[def.editPermission]);
  if ((stage.exclude?.(r) ?? []).includes(user.id)) return false;
  const holder = stage.holder?.(r);
  return !holder || holder.id === user.id;
}
