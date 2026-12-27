// Light, unless someone chose dark. It runs before the page is drawn, so that nothing flashes.
const { classList } = document.documentElement;
const showTheme = () => classList.toggle("dark-mode", localStorage.getItem("theme") === "dark");

showTheme();
// The browser may bring back a page from before the change.
addEventListener("pageshow", showTheme);
addEventListener("click", ({ target }) => {
  if (!target.closest("#theme")) return;
  localStorage.setItem("theme", classList.contains("dark-mode") ? "light" : "dark");
  showTheme();
});
