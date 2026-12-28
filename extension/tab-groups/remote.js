const machinesBox = document.getElementById("machines");
const showAdd = document.getElementById("show-add");
const addForm = document.getElementById("add");
const newMachine = document.getElementById("new-machine");
const addError = document.getElementById("add-error");

async function ask(question) {
  const answer = await globalThis.patchromeAsk(question);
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
  button.append(element("span", "detail", [site, tab.session].filter((part) => part !== "").join(" \u00b7 ")));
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
  open.setAttribute("aria-expanded", "false");
  const hint = element("span", "hint", "Show tabs");
  open.append(hint);
  const remove = element("button", "remove", "\u00d7");
  remove.title = `Remove ${name} from this list`;
  remove.setAttribute("aria-label", remove.title);
  row.append(open, remove);
  const tabs = element("div", "tabs");
  tabs.hidden = true;
  section.append(row, tabs);

  const setOpen = (isOpen) => {
    open.setAttribute("aria-expanded", String(isOpen));
    tabs.hidden = !isOpen;
  };
  const showError = (message) => {
    const line = element("p", "error", message);
    line.setAttribute("role", "alert");
    tabs.replaceChildren(line);
    setOpen(true);
  };
  const showTabs = async () => {
    open.disabled = true;
    open.classList.add("busy");
    hint.textContent = "Connecting";
    try {
      const answer = await ask({ ask: "tabs", machine: name });
      const waitingFirst = answer.tabs.toSorted(
        (a, b) => Number(b.handoffReason !== undefined) - Number(a.handoffReason !== undefined),
      );
      tabs.replaceChildren(
        ...waitingFirst.map((tab) => tabButton(name, tab, showError)),
        ...(waitingFirst.length === 0 ? [element("p", "", "No agent has a tab open there right now.")] : []),
        ...answer.notes.map((note) => element("p", "", note)),
      );
      hint.textContent = waitingFirst.length === 1 ? "1 tab" : `${waitingFirst.length} tabs`;
      setOpen(true);
    } catch (error) {
      showError(error.message);
      hint.textContent = "Not reached";
    }
    open.classList.remove("busy");
    open.disabled = false;
  };
  // Opening the machine again reads its tabs again.
  open.addEventListener("click", () => {
    if (tabs.hidden) void showTabs();
    else setOpen(false);
  });
  const removeMachine = async () => {
    await ask({ ask: "remove-machine", machine: name });
    await showMachines();
  };
  remove.addEventListener("click", () => void removeMachine().catch((error) => showError(error.message)));
  if (isConnected) void showTabs();
  return { section, showTabs };
}

function showAddForm(isShown) {
  addForm.hidden = !isShown;
  showAdd.hidden = isShown;
}
showAdd.addEventListener("click", () => {
  showAddForm(true);
  newMachine.focus();
});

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
  document.getElementById("no-machines").hidden = machines.length > 0;
  showAddForm(machines.length === 0);
  machinesBox.replaceChildren(...sections.map(({ section }) => section));
  await sections.find(({ name }) => name === connectTo)?.showTabs();
}

showMachines().catch((error) => {
  addError.textContent = error.message;
  addError.hidden = false;
});
