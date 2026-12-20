const query = new URLSearchParams(location.search);
for (const field of ["title", "host", "session"]) document.getElementById(field).textContent = query.get(field);
for (const button of document.querySelectorAll("button[data-decision]")) {
  button.addEventListener("click", () =>
    chrome.runtime.sendMessage({
      kind: "adoptDecision",
      approvalId: query.get("approvalId"),
      decision: button.dataset.decision,
    }),
  );
}
