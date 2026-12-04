import { test, expect } from "@playwright/test";
import { JSDOM } from "jsdom";
import { hasUnsavedWork } from "../src/lib/unsaved-work";

/**
 * The automatic update reload (components/pwa-provider.tsx) waits while
 * someone is in the middle of something. It used to reload after five idle
 * minutes regardless, taking a half-written note or an open dialog with it.
 */

function doc(body: string, focus?: string) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`);
  if (focus) (dom.window.document.querySelector(focus) as HTMLElement).focus();
  return dom.window.document;
}

test("nothing in progress: the update may reload", () => {
  expect(hasUnsavedWork(doc("<main><p>Hello</p><textarea></textarea><input value=''></main>"))).toBe(false);
});

test("an open dialog or sheet holds it back; a closed one does not", () => {
  expect(hasUnsavedWork(doc('<div role="dialog" data-state="open">Edit task</div>'))).toBe(true);
  expect(hasUnsavedWork(doc('<div role="alertdialog" data-state="open">Delete?</div>'))).toBe(true);
  expect(hasUnsavedWork(doc('<div role="dialog" data-state="closed"></div>'))).toBe(false);
});

test("text in a textarea or an editable region holds it back", () => {
  const withNote = doc("<textarea></textarea>");
  withNote.querySelector("textarea")!.value = "Buy milk and";
  expect(hasUnsavedWork(withNote)).toBe(true);
  expect(hasUnsavedWork(doc('<div contenteditable="true">Dear Grandma,</div>'))).toBe(true);
  expect(hasUnsavedWork(doc('<div contenteditable="true">   </div>'))).toBe(false);
});

test("a typed title in the focused field holds it back; a filled search box elsewhere does not", () => {
  const typing = doc('<input id="title" type="text">', "#title");
  typing.querySelector("input")!.value = "Take out the bins";
  expect(hasUnsavedWork(typing)).toBe(true);

  const search = doc('<input id="search" type="search"><button id="b">x</button>', "#b");
  search.querySelector("input")!.value = "pasta";
  expect(hasUnsavedWork(search)).toBe(false);
});

test("read-only and disabled fields are not work in progress", () => {
  const d = doc('<textarea readonly>shown text</textarea><textarea disabled>more</textarea>');
  expect(hasUnsavedWork(d)).toBe(false);
});
