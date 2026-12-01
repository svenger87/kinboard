// Paste into the webview's devtools console on a running designed layout.
// Run the same snippet in an ordinary browser at the same window size.
// It reads geometry only; it sends nothing to the server.
(() => {
  const round = (n) => Math.round(n * 100) / 100;
  const rect = (element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x: round(x), y: round(y), width: round(width), height: round(height) };
  };
  const widgets = [...document.querySelectorAll("[data-layout-id]")].map((element) => {
    const style = getComputedStyle(element);
    return {
      id: element.getAttribute("data-layout-id"),
      widget: element.getAttribute("data-layout-item"),
      rect: rect(element),
      fontSize: style.fontSize,
      overflowX: element.scrollWidth > element.clientWidth,
      overflowY: element.scrollHeight > element.clientHeight,
    };
  });
  const result = {
    url: location.href,
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    screen: { width: screen.width, height: screen.height },
    widgets,
  };
  console.log(JSON.stringify(result, null, 2));
  return result;
})();
