import { expect, test } from "@playwright/test";
import { ChatImage } from "../../src/components/agent/v2/ChatImage";

const image = (src: string) => ChatImage({ src, alt: "Fixture image" });

test("chat puts public image URLs behind the image-only proxy", () => {
  for (const src of ["https://images.example/tile.png", "//images.example/tile.png"]) {
    const rendered = image(src);
    expect(rendered.type).toBe("img");
    const url = new URL(rendered.props.src!, "https://bos.example");
    expect(url.origin).toBe("https://bos.example");
    expect(url.pathname).toBe("/api/media-proxy");
    expect(url.searchParams.get("scope")).toBe("chat");
    expect(url.searchParams.get("src")).toBe("https://images.example/tile.png");
    expect(rendered.props.referrerPolicy).toBe("no-referrer");
  }
});

test("chat image markup can display a VFS file but cannot choose the LAN proxy", () => {
  const vfs = "/api/fs/raw?path=%2FImages%2Ftile.png";
  expect(image(vfs).props.src).toBe(vfs);
  for (const src of [
    "/api/media-proxy?src=http%3A%2F%2F127.0.0.1%2Ffixture.png",
    "/api/fs/raw/../../../api/media-proxy?src=http%3A%2F%2F127.0.0.1%2Ffixture.png",
    "/\\images.example/tile.png",
  ]) {
    expect(image(src).type).toBe("span");
    expect(image(src).props.children).toBe("Fixture image");
  }
});
