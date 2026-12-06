(function () {
  var p = null;
  try {
    p = localStorage.getItem("mize:theme");
  } catch (e) {}
  try {
    var sysDark =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
    var d = p === "dark" || (p !== "light" && sysDark);
    document.documentElement.classList.toggle("dark", d);
    document.documentElement.style.colorScheme = d ? "dark" : "light";
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute("content", d ? "#141416" : "#ffffff");
  } catch (e) {}
})();
