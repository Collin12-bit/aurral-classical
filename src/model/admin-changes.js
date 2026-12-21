// Changes made from the admin page (admin-page.js). Like a work page's
// favourites, each is applied straight away when the catalogue allows, or
// left for the model worker (work-pages.js `writeWorkMutation`); each sets a
// value, so applying one twice changes nothing.
//
//   album-state     { albumId, state }: "classical" or "not_classical" pins
//                   the album, so its tracks follow; "rules" lifts the pin.
//   conductor-tags  { performanceId }: drops the conductor credits a person
//                   set, so the next scan credits the tagged conductor.
import { transaction } from "./database.js";

export const ALBUM_STATES = ["classical", "not_classical", "rules"];
const actorOf = (user) => `admin:${user.id}`;

export function applyAdminMutation(c, change, user) {
  if (user?.role !== "admin") throw new Error("Only an admin can do this");
  return transaction(c.db, () => {
    if (change.command === "album-state") {
      const albumId = String(change.albumId || "");
      if (!albumId || !ALBUM_STATES.includes(change.state))
        throw new Error("Unknown album change");
      const instance = c.db.prepare("SELECT id FROM core_instance LIMIT 1").get();
      if (!instance) throw new Error("The catalogue hasn't read this album");
      const target = c.albumTarget(instance.id, albumId);
      if (change.state === "rules")
        c.db.prepare("UPDATE classification SET pinned=0,updated_at=? WHERE target_id=?").run(Date.now(), target);
      else
        c.db
          .prepare(
            `INSERT INTO classification VALUES (?,?,1,0,?,1,?) ON CONFLICT(target_id)
             DO UPDATE SET state=excluded.state,pinned=1,evidence=excluded.evidence,updated_at=excluded.updated_at`,
          )
          .run(target, change.state, JSON.stringify({ admin: true }), Date.now());
      c.audit(change.state === "rules" ? "classification.unpin" : "classification.pin", target, { albumId, state: change.state }, actorOf(user));
      return { ok: true };
    }
    if (change.command === "conductor-tags") {
      const performance = String(change.performanceId || "");
      const removed = c.db
        .prepare("UPDATE credit SET state='removed' WHERE target_id=? AND role='conductor' AND source='manual' AND state='active'")
        .run(performance).changes;
      if (removed) c.audit("credit.remove", performance, { role: "conductor", removed }, actorOf(user));
      return { ok: true };
    }
    throw new Error("Unknown admin change");
  });
}
