const machinesBox = document.getElementById("machines");
const addForm = document.getElementById("add");
const newMachine = document.getElementById("new-machine");
const addError = document.getElementById("add-error");

async function ask(question) {
  const answer = await chrome.runtime.sendMessage({ kind: "remoteList", question });
  if (answer?.error !== undefined) throw new Error(answer.error);
  return answer;
}

function element(tag, className, text) {
  const made = document.createElement(tag);
  made.className = className;
  if (text !== undefined) made.textContent = text;
  return made;
}

function siteOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function tabButton(machine, tab, showError) {
  const button = element("button", "tab");
  const site = siteOf(tab.url);
  button.append(element("span", "title", tab.title || site || "Blank tab"));
  if (tab.handoffReason !== undefined)
    button.append(element("span", "detail waits", `Needs you: ${tab.handoffReason}`));
  button.append(element("span", "detail", [site, tab.session].filter((part) => part !== "").join(" - ")));
  button.title = tab.url;
  const openTab = async () => {
    button.disabled = true;
    try {
      const { profile, session, tab: id } = tab;
      await ask({ ask: "open-tab", machine, profile, session, tab: id });
      window.close();
    } catch (error) {
      button.disabled = false;
      showError(error.message);
    }
  };
  button.addEventListener("click", () => void openTab());
  return button;
}

function machineSection({ name, isConnected }) {
  const section = element("section", "");
  const row = element("div", "machine");
  const open = element("button", "name", name);
  const hint = element("span", "hint", "Show tabs");
  open.append(hint);
  const remove = element("button", "remove", "Remove");
  remove.setAttribute("aria-label", `Remove ${name}`);
  row.append(open, remove);
  const tabs = element("div", "");
  section.append(row, tabs);

  const showError = (message) => {
    const line = element("p", "error", message);
    line.setAttribute("role", "alert");
    tabs.replaceChildren(line);
  };
  const showTabs = async () => {
    open.disabled = true;
    hint.textContent = "Connecting";
    try {
      const answer = await ask({ ask: "tabs", machine: name });
      const waitingFirst = answer.tabs.toSorted(
        (a, b) => Number(b.handoffReason !== undefined) - Number(a.handoffReason !== undefined),
      );
      tabs.replaceChildren(
        ...waitingFirst.map((tab) => tabButton(name, tab, showError)),
        ...(waitingFirst.length === 0 ? [element("p", "", "No open tabs")] : []),
        ...answer.notes.map((note) => element("p", "", note)),
      );
      hint.textContent = "Refresh";
    } catch (error) {
      showError(error.message);
      hint.textContent = "Try again";
    }
    open.disabled = false;
  };
  open.addEventListener("click", () => void showTabs());
  const removeMachine = async () => {
    await ask({ ask: "remove-machine", machine: name });
    section.remove();
  };
  remove.addEventListener("click", () => void removeMachine().catch((error) => showError(error.message)));
  if (isConnected) void showTabs();
  return { section, showTabs };
}

async function addMachine() {
  addError.hidden = true;
  if (newMachine.value.trim() === "") return;
  try {
    const { machine } = await ask({ ask: "add-machine", machine: newMachine.value });
    newMachine.value = "";
    await showMachines(machine);
  } catch (error) {
    addError.textContent = error.message;
    addError.hidden = false;
  }
}
addForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void addMachine();
});

async function showMachines(connectTo) {
  const { machines } = await ask({ ask: "machines" });
  const sections = machines.map((machine) => ({ name: machine.name, ...machineSection(machine) }));
  machinesBox.replaceChildren(...sections.map(({ section }) => section));
  await sections.find(({ name }) => name === connectTo)?.showTabs();
}

showMachines().catch((error) => {
  addError.textContent = error.message;
  addError.hidden = false;
});
