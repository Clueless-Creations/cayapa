import { App } from "@modelcontextprotocol/ext-apps";
const app = new App({ name: "Cayapa", version: "1.0.0" }, {});
const root = document.querySelector("main");
let input = {};
let generation = 0;
let composer;
function rememberComposer(data, selector, draft) {
  composer = { conversation: data.conversation, operator: data.operator, actor: data.actor, selected: selector.value, text: draft.value };
}
function element(tag, text, parent = root) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}
function button(label, run, parent = root) {
  const node = element("button", label, parent);
  node.onclick = async () => {
    node.disabled = true;
    try {
      await run();
    } catch (error) {
      element("p", error.message);
    } finally {
      node.disabled = false;
    }
  };
  return node;
}
async function call(name, args = {}) {
  const response = await app.callServerTool({ name, arguments: args });
  if (response.isError)
    throw Error(
      response.structuredContent?.error?.message ||
        response.structuredContent?.outcome ||
        "Cayapa could not complete the request.",
    );
  return response.structuredContent;
}
async function navigate(name, args = {}) {
  const version = ++generation;
  root.replaceChildren();
  element("p", "Loading…");
  let result;
  try {
    result = await call(name, args);
  } catch (error) {
    if (version === generation) {
      root.replaceChildren();
      element("p", error.message);
      button("Try again", () => navigate(name, args));
      button("Exchanges", () => navigate("list_exchanges"));
    }
    return;
  }
  if (version === generation) render(result, args);
}
function directIntent(row, args) {
  const card = element("article", "");
  element("strong", row.id + " · " + row.outcome, card);
  element("p", row.actor + " for " + row.owner + " → " + row.audience.join(", ") + " · " + row.peerAddress, card);
  element("small", "Review: " + row.review + " · digest " + row.bodySha256, card);
  if (row.text !== undefined) element("p", row.text, card);
  if (row.review === "pending" && row.text === undefined) {
    button("Review staged text", () => navigate("review_direct_intent", { id: row.id }), card);
    return;
  }
  if (row.review === "pending")
    for (const decision of ["approve", "reject"])
      button(
        decision,
        async () => {
          await call("decide_direct_intent", {
            id: row.id,
            actor: row.actor,
            audience: row.audience,
            bodySha256: row.bodySha256,
            decision,
          });
          await navigate("list_exchanges", args);
        },
        card,
      );
}
function directAdmission(row) {
  const card = element("article", "");
  element("strong", row.peer + " → " + row.actor, card);
  element("p", row.peerOwner + " · " + row.peerAddress + " · " + row.scope, card);
  element("p", new Date(row.notBefore * 1000).toISOString() + " through " + new Date(row.expiresAt * 1000).toISOString(), card);
  element("small", row.id + " · " + row.review + " · " + row.digest, card);
  if (row.review === "pending" || row.review === "approving") {
    for (const decision of row.review === "approving" ? ["approve"] : ["approve", "reject"])
      button(decision, async () => {
        await call("decide_direct_admission", { id: row.id, actor: row.actor, digest: row.digest, decision });
        await navigate("pending_direct_admissions");
      }, card);
  }
}
function render(data, args) {
  root.replaceChildren();
  const name = data.viewTool;
  if (name !== "get_conversation" || composer?.conversation !== data.conversation ||
      composer?.operator !== data.operator || composer?.actor !== data.actor) composer = undefined;
  element(
    "h2",
    {
      list_exchanges: "Exchanges",
      review_direct: "Review direct intent",
      review_peer: "Review pinned peer admission",
      pending_direct_admissions: "Pending direct admissions",
      get_conversation: data.title || "Conversation",
      stage_message: "Review outgoing draft",
      review_draft: "Review outgoing draft",
      list_drafts: "Pending outgoing drafts",
      list_admissions: "Pending admissions",
      review_admission: "Review admission",
      open_new_thread_form: "New conversation",
    }[name] || "Cayapa",
  );
  if (!["get_conversation", "stage_message", "review_draft"].includes(name)) element("p", [data.profile, data.operator, data.conversation].filter(Boolean).join(" · "));
  if (!data.conversation) void app.updateModelContext({ structuredContent: { profile: data.profile } }).catch(() => {});
  if (name !== "list_exchanges") button("Exchanges", () => navigate("list_exchanges"));
  if (name === "pending_direct_admissions") {
    for (const row of data.items) directAdmission(row);
    if (!data.items.length) element("p", "No pending direct admissions.");
    if (data.next) button("Next page", () => navigate(name, { after: data.next }));
  }
  if (name === "review_peer") directAdmission(data);
  if (name === "review_direct") directIntent(data, {});
  if (name === "list_exchanges") {
    button(
      "Pending admissions" +
        (data.invitations?.length ? " (" + data.invitations.length + (data.moreInvitations ? "+" : "") + ")" : ""),
      () => navigate("list_admissions"),
    );
    button("Outgoing drafts" + (data.draftCount ? " (" + data.draftCount + ")" : ""), () => navigate("list_drafts"));
    if (data.directConfigured) button("Direct peer admissions", () => navigate("pending_direct_admissions"));
    button("New conversation", () => navigate("open_new_thread_form"));
    for (const row of data.items) {
      const card = element("article", "");
      if (row.sealed) {
        element("strong", row.id + " · payload sealed", card);
        element("p", row.actors.map((actor) => actor.id).join(", ") + " · delivery unconfirmed", card);
        continue;
      }
      button(row.title, () => navigate("get_conversation", { conversation: row.id }), card);
      if (row.delivery?.preview) element("p", row.delivery.preview, card);
      element(
        "small",
        row.delivery
          ? "Latest visible #" +
              row.delivery.sequence +
              " · " +
              (row.delivery.receiptObserved ? "receipt recorded" : "stored, no receipt observed")
          : "No visible contributions",
        card,
      );
      element(
        "p",
        row.actors.map((a) => a.kind + " " + a.name).join(", ") + " · " + row.activeReaders + " current readers",
        card,
      );
      const people = element("details", "", card);
      element("summary", "Audience", people);
      for (const actor of row.audience) element("small", actor.name + " (" + actor.id + ")", people);
      if (row.audienceOmitted) element("small", "Additional members omitted", people);
    }
    for (const invite of data.invitations || []) {
      const card = element("article", "");
      element("strong", invite.title + " · admission pending", card);
      element("p", invite.inviter.name + " invited " + invite.actor.name + " · " + invite.conversation, card);
      element("small", "Invitation metadata only · history: " + invite.history, card);
    }
    if (data.directError) element("p", data.directError);
    if (data.direct) {
      element("h3", "Direct exchanges");
      for (const row of data.direct.items) {
        directIntent(row, args);
      }
      for (const row of data.direct.received.items) {
        const card = element("article", "");
        element("strong", row.id + " · receiver custody", card);
        element("p", row.actor + " → " + row.audience.join(", ") + " · " + row.operator, card);
        if (row.peerAddress) element("small", "Peer: " + row.peerAddress, card);
      }
      if (data.direct.received.next)
        button("Next received page", () => navigate(name, { ...args, receivedAfter: data.direct.received.next }));
      if (data.direct.next)
        button("Next direct page", () => navigate(name, { ...args, directAfter: data.direct.next }));
    }
    if (data.next) button("Next page", () => navigate(name, { ...args, cursor: data.next }));
  }
  if (name === "list_drafts") {
    if (!data.items.length) element("p", "No pending drafts.");
    for (const draft of data.items)
      button(draft.conversation + " · " + draft.id, () =>
        navigate("review_draft", { id: draft.id, actor: draft.actor }),
      );
  }
  if (name === "list_admissions") {
    if (!data.items.length && !data.invitations.items.length) element("p", "No pending requests.");
    for (const invite of data.invitations.items) {
      const card = element("article", "");
      element("strong", invite.inviter.name + " invited " + invite.actor.name + " to " + invite.title, card);
      element(
        "p",
        invite.conversation + " · " + invite.actor.id + " · " + invite.role + " · history: " + invite.history,
        card,
      );
      for (const decision of ["approve", "reject"])
        button(
          decision,
          async () => {
            await call("manage_admission", {
              conversation: invite.conversation,
              invitedActor: invite.actor.id,
              decision,
            });
            await navigate("list_admissions");
          },
          card,
        );
    }
    if (data.invitations.next) button("Next invitations", () => navigate(name, { cursor: data.invitations.next }));
    for (const row of data.items)
      button(row.name + " · " + row.destination, () => navigate("review_admission", { request: row.id }));
  }
  if (name === "review_admission") {
    element("p", data.source + " requests " + data.name + " in " + data.title + " (" + data.conversation + ")");
    if (data.status === "pending")
      for (const decision of ["approve", "reject"])
        button(decision, async () => {
          await call("manage_admission", { request: args.request, conversation: data.conversation, decision });
          await navigate("list_admissions");
        });
  }
  if (name === "open_new_thread_form") {
    element("p", "Creator: " + data.actor.name + " (" + data.actor.id + ")");
    if (data.actor.kind !== "person") {
      element("p", "Use a person credential to create an owner conversation.");
      return;
    }
    const title = element("input", "", element("label", "Title "));
    title.placeholder = "Conversation title";
    element("p", "Initial audience: " + data.actor.name + " (" + data.actor.id + ")");
    const intentKey = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    button("Create conversation", async () => {
      await call("create_conversation", { title: title.value, intentKey });
      await navigate("list_exchanges");
    });
  }
  if (name === "get_conversation" || name === "stage_message" || name === "review_draft") {
    const conversation = data.conversation;
    const readers = data.audience.members.filter((m) => !m.accessEnded);
    const people = element("details", "");
    element("summary", "Audience · " + readers.length + (data.audience.omitted ? "+ members" : readers.length === 1 ? " member" : " members"), people);
    if (data.id) people.open = true;
    for (const { actor } of readers) {
      const person = element("div", actor.name, people);
      element("small", actor.id, person);
    }
    if (data.audience.omitted) element("small", "Additional members omitted", people);
    const info = element("details", "");
    element("summary", "Conversation details", info);
    for (const value of [data.profile, data.operator, conversation].filter(Boolean)) element("small", value, info);
    void app
      .updateModelContext({ structuredContent: { conversation_id: conversation, profile: data.profile } })
      .catch(() => {});
    button("↻ Refresh", () =>
      data.id ? navigate("review_draft", { id: data.id, actor: data.actor }) : navigate(name, args),
    );
    if (name === "get_conversation" && !data.items?.length) element("p", "No visible messages.");
    for (const row of data.items || []) {
      const card = element("article", "");
      element("strong", row.author.name, card);
      element(
        "p",
        row.removed ? "Removed by " + row.removed.by : (row.text ?? row.content?.fallback ?? "Opaque contribution"),
        card,
      );
      const details = element("details", "", card);
      element("summary", "Message details", details);
      element("small", "#" + row.convSeq + " · owner " + row.owner.name, details);
      element(
        "small",
        row.receivedBy.length
          ? "Receipt recorded: " + row.receivedBy.map((r) => r.actor.name).join(", ")
          : "Recorded by operator · no receipt observed",
        details,
      );
    }
    if (data.omitted) button("Next page", () => navigate(name, { ...args, afterSeq: data.next }));
    if (data.status && data.status !== "pending") {
      element("p", "Draft " + data.id + " · " + data.status);
      return;
    }
    const label = element("label", "Reply as");
    const selector = element("select", "", label);
    const choices =
      data.actingActors || readers.filter((m) => m.actor.id === data.actor && m.role !== "reader").map((m) => m.actor);
    for (const actor of choices) {
      const ambiguous = choices.some((other) => other.name === actor.name && other.id !== actor.id);
      element("option", actor.name + " · " + actor.kind + (ambiguous ? " · " + actor.id : ""), selector).value = actor.id;
    }
    if (data.id) {
      selector.value = data.actor;
      selector.disabled = true;
    }
    const draft = element("textarea", "", element("label", data.id ? "Staged message" : "Reply"));
    draft.placeholder = "Write a reply…";
    draft.value = composer?.text ?? data.text ?? "";
    if (composer) selector.value = composer.selected;
    const feedback = element("small", "");
    feedback.setAttribute("role", "status");
    if (!data.id) {
      selector.onchange = draft.oninput = () => {
        rememberComposer(data, selector, draft);
        feedback.textContent = "";
      };
      if (choices.length && !selector.value) feedback.textContent = "Choose a current actor to review your reply.";
    }
    if (!choices.length || data.audience.omitted) {
      feedback.textContent = !choices.length ? "No current actor can post in this conversation." :
        "The full audience must be available before you can send a reply.";
      draft.readOnly = true;
      if (!data.id) return;
    }
    if (data.id) draft.readOnly = true;
    if (!data.id)
      button("Ask host to draft", () =>
        app.sendMessage({
          role: "user",
          content: [{ type: "text", text: "Draft a reply for the selected Cayapa conversation." }],
        }),
      );
    if (!data.id) {
      if (choices.length && !data.audience.omitted)
        button("Review reply", async () => {
          if (!selector.value || !draft.value.trim() || new TextEncoder().encode(draft.value).length > 8192) {
            feedback.textContent = !selector.value ? "Choose who to reply as." : !draft.value.trim() ?
              "Write a reply before reviewing it." : "Shorten your reply to 8192 bytes or fewer.";
            (selector.value ? draft : selector).focus();
            return;
          }
          const actor = selector.value;
          try {
            const staged = await call("stage_message", { conversation, actor, text: draft.value });
            if (draft.isConnected) render(staged, { actor, id: staged.id });
          } catch (error) {
            feedback.textContent = error.message;
          }
        }).className = "primary";
      return;
    }
    const intentKey = data.id;
    element("p", "Draft " + data.id + " · awaiting approval");
    button("Reject draft", async () => {
      await call("reject_draft", { id: data.id, actor: data.actor });
      await navigate("list_drafts");
    });
    if (selector.value && !data.audience.omitted)
      button("Send to displayed audience", async () => {
        await call("send", {
          conversation,
          text: draft.value,
          intentKey,
          actor: selector.value,
          audience: readers.map((m) => m.actor.id),
          draft: data.id,
        });
        await navigate("get_conversation", { conversation });
      });
  }
}
app.ontoolinput = (message) => {
  input = message.arguments || {};
};
app.ontoolresult = (result) => {
  ++generation;
  if (result.isError) root.textContent = result.structuredContent?.error?.message || "Request failed.";
  else render(result.structuredContent, input);
};
function applyHostInsets(context) {
  if (!context?.safeAreaInsets) return;
  for (const edge of ["top", "right", "bottom", "left"]) {
    const inset = context.safeAreaInsets[edge];
    if (Number.isFinite(inset)) document.body.style.setProperty("--host-" + edge, Math.max(0, inset) + "px");
  }
}
app.onhostcontextchanged = applyHostInsets;
app.connect().then(() => applyHostInsets(app.getHostContext())).catch(() => {
  root.textContent = "Open this view in an MCP Apps host.";
});
