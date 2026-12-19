import { createSignal, onSettled, Show } from "solid-js";
import type { RemovedRecording, Session } from "../../shared/types";
import { request } from "../lib/api";
import { rememberFocus } from "../lib/dismissable";
import { keptNote, plainRecordsNote, removalPrompt } from "../lib/notices";
import { Icon } from "./icon";

function RemoveDialog(props: { session: Session; subagents: Session[]; conflict: boolean; close: () => void; removed: (result: RemovedRecording) => void }) {
  let dialog!: HTMLDialogElement;
  const restore = rememberFocus();
  const [removing, setRemoving] = createSignal(false);
  const [error, setError] = createSignal("");
  const prompt = () => removalPrompt(props.subagents, props.conflict);
  onSettled(() => { dialog.showModal(); return () => restore(dialog); });
  const remove = async () => {
    setRemoving(true); setError("");
    try {
      const result = await request<RemovedRecording>(`/api/sessions/${props.session.id}`, { method: "DELETE", body: "{}" });
      dialog.close();
      props.removed(result);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); setRemoving(false); }
  };
  // Cancel comes first in the dialog, so it takes the opening focus and Enter cannot remove by accident.
  return <dialog ref={dialog} class="confirm-dialog" aria-labelledby="remove-recording-title" aria-describedby="remove-recording-detail" onClose={props.close}>
    <h2 id="remove-recording-title">{prompt().question}</h2>
    <div id="remove-recording-detail">
      <p class="confirm-subject" title={props.session.title}>{props.session.title}</p>
      <p>{prompt().consequence}</p>
      <Show when={prompt().staying}><p>{prompt().staying}</p></Show>
      <Show when={prompt().replacement}><p>{prompt().replacement}</p></Show>
    </div>
    <Show when={error()}><p role="alert" class="error-text">{error()}</p></Show>
    <div class="confirm-actions"><button type="button" class="secondary-button" disabled={removing()} onClick={() => dialog.close()}>Cancel</button><button type="button" class="secondary-button danger-button" disabled={removing()} onClick={() => void remove()}>{removing() ? "Removing…" : "Remove from Blackbox"}</button></div>
  </dialog>;
}

/** What the replay header says about how Blackbox holds this recording: that its file is gone and the index's copy is
 *  all there is, which is the one state a recording can be removed from, and that some of its records are stored
 *  plainly. `conflict` says a different file has since taken the kept recording's path. Nothing renders for a recording that mirrors a file on disk record for record. */
export function RecordingNotices(props: { session: Session; conflict: boolean; removed: (result: RemovedRecording) => void; notify: (message: string) => void }) {
  const [subagents, setSubagents] = createSignal<Session[] | null>(null);
  const [loading, setLoading] = createSignal(false);
  // The confirmation states what goes with the recording, so it opens once the recording's subagents are known. The
  // button stays enabled meanwhile, since a disabled one would drop the focus the closing dialog returns to it.
  const ask = async () => {
    if (loading()) return;
    setLoading(true);
    try { setSubagents(props.session.isAgent ? [] : await request<Session[]>(`/api/sessions/${props.session.id}/subagents`)); }
    catch (error) { props.notify(error instanceof Error ? error.message : "Could not read this recording's subagents"); }
    finally { setLoading(false); }
  };
  return <Show when={props.session.missingSince || props.session.degradedCount}>
    <div class="recording-notices">
      <Show when={props.session.missingSince}><p class="recording-notice recording-kept"><Icon name="info" size={14} /><span>{keptNote(props.conflict)}</span><button type="button" class="text-button remove-recording" aria-busy={loading() ? "true" : undefined} onClick={() => void ask()}>Remove from Blackbox</button></p></Show>
      <Show when={plainRecordsNote(props.session)}>{note => <p class="recording-notice recording-plain"><Icon name="alert" size={14} /><span>{note()}</span></p>}</Show>
    </div>
    <Show when={subagents()}>{agents => <RemoveDialog session={props.session} subagents={agents()} conflict={props.conflict} close={() => setSubagents(null)} removed={props.removed} />}</Show>
  </Show>;
}
