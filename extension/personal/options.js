const blocked = document.getElementById("blocked-hosts");
const allowed = document.getElementById("allowed-hosts");
// Accepts a pasted URL as well as a bare host.
const hostsIn = (text) => [
  ...new Set(
    text
      .split("\n")
      .map((line) =>
        line
          .trim()
          .toLowerCase()
          .replace(/^[a-z]+:\/\//, "")
          .replace(/[/:].*$/, ""),
      )
      .filter((host) => host !== ""),
  ),
];

const stored = await chrome.storage.local.get({ blockedHosts: [], allowedHosts: [] });
blocked.value = stored.blockedHosts.join("\n");
allowed.value = stored.allowedHosts.join("\n");

async function save() {
  const blockedHosts = hostsIn(blocked.value);
  const allowedHosts = hostsIn(allowed.value);
  await chrome.storage.local.set({ blockedHosts, allowedHosts });
  blocked.value = blockedHosts.join("\n");
  allowed.value = allowedHosts.join("\n");
  document.getElementById("saved").textContent = "Saved.";
}

document.getElementById("save").addEventListener("click", () => void save());
