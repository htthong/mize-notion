(function () {
  try {
    var p = localStorage.getItem("mize:theme");
    var d =
      p === "dark" ||
      (p !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", d);
    document.documentElement.style.colorScheme = d ? "dark" : "light";
  } catch (e) {}
})();
