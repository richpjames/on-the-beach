import { describe, test, expect } from "bun:test";
import { hostSourceForUrl, stripTrackingParams } from "../../domain/host-source";

describe("hostSourceForUrl — the registrable label", () => {
  test("takes the site's own label, not a subdomain", () => {
    expect(hostSourceForUrl("https://blog.stereogum.com/post/1")).toEqual({ name: "stereogum" });
    expect(hostSourceForUrl("https://www.stereogum.com/")).toEqual({ name: "stereogum" });
    expect(hostSourceForUrl("https://ra.co/reviews/1")).toEqual({ name: "ra" });
  });

  test("a bare two-label host is its own name", () => {
    expect(hostSourceForUrl("https://pitchfork.com/story/x/")).toEqual({ name: "pitchfork" });
    expect(hostSourceForUrl("http://example.com")).toEqual({ name: "example" });
  });

  test("two-part TLDs take the label before both", () => {
    expect(hostSourceForUrl("https://www.theguardian.co.uk/music")).toEqual({
      name: "theguardian",
    });
    expect(hostSourceForUrl("https://news.com.au/arts")).toEqual({ name: "news" });
    expect(hostSourceForUrl("https://blog.example.co.jp/post")).toEqual({ name: "example" });
    expect(hostSourceForUrl("https://example.co.nz/")).toEqual({ name: "example" });
    expect(hostSourceForUrl("https://example.com.br/")).toEqual({ name: "example" });
  });

  test("a look-alike domain never borrows a modelled source's name", () => {
    // ebay.com.de is registrable by anyone: its registrable label is "com",
    // not "ebay" — the ebay.com.de lesson.
    expect(hostSourceForUrl("https://ebay.com.de/itm/1")).toEqual({ name: "com" });
    expect(hostSourceForUrl("https://bandcamp.phishing.net/album/x")).toEqual({ name: "phishing" });
  });

  test("IP literals, intranet names and non-http URLs name no site", () => {
    expect(hostSourceForUrl("http://127.0.0.1:8080/page")).toBeNull();
    expect(hostSourceForUrl("http://192.168.1.4/")).toBeNull();
    expect(hostSourceForUrl("http://[::1]/page")).toBeNull();
    expect(hostSourceForUrl("http://localhost/page")).toBeNull();
    expect(hostSourceForUrl("http://intranet/page")).toBeNull();
    expect(hostSourceForUrl("ftp://example.com/file")).toBeNull();
    expect(hostSourceForUrl("not a url")).toBeNull();
  });

  test("case and trailing dots don't change the name", () => {
    expect(hostSourceForUrl("https://WWW.Stereogum.COM./post")).toEqual({ name: "stereogum" });
  });
});

describe("stripTrackingParams", () => {
  test("strips share ids, campaign tags and affiliate markers", () => {
    expect(
      stripTrackingParams("https://open.spotify.com/album/abc?si=xyz&utm_source=twitter"),
    ).toBe("https://open.spotify.com/album/abc");
    expect(
      stripTrackingParams("https://music.amazon.com/albums/B0X?ref=foo&tag=bar&ascsubtag=baz"),
    ).toBe("https://music.amazon.com/albums/B0X");
    expect(stripTrackingParams("https://example.com/x?fbclid=1&gclid=2")).toBe(
      "https://example.com/x",
    );
  });

  test("keeps what identifies the record or the storefront", () => {
    expect(
      stripTrackingParams(
        "https://music.amazon.com/albums/B0X?marketplaceId=ATVPDKIKX0DER&musicTerritory=US",
      ),
    ).toBe("https://music.amazon.com/albums/B0X?marketplaceId=ATVPDKIKX0DER&musicTerritory=US");
    expect(stripTrackingParams("https://music.apple.com/us/album/memoria/6783470771")).toBe(
      "https://music.apple.com/us/album/memoria/6783470771",
    );
    expect(stripTrackingParams("https://tidal.com/album/123/u")).toBe(
      "https://tidal.com/album/123/u",
    );
  });

  test("strips the fragment — a variant anchor is not the record", () => {
    expect(stripTrackingParams("https://www.roughtrade.com/product/x#variant")).toBe(
      "https://www.roughtrade.com/product/x",
    );
  });

  test("an unparseable URL comes back unchanged", () => {
    expect(stripTrackingParams("not a url")).toBe("not a url");
  });
});
