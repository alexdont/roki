defmodule Roki.PencariTest do
  use ExUnit.Case, async: false

  alias Roki.Pencari

  @streams [
    %{
      "name" => "PencariMovie",
      "description" => "Forward your files to the bot.",
      "externalUrl" => "https://t.me/somebot"
    },
    %{
      "url" => "https://stream1.pencarimovie.com/api/download/one/Inception.2010.2160p.mkv",
      "name" => "PencariMovie 4K\nHDR",
      "description" =>
        "Inception.2010.2160p.BluRay.x265.mkv · 🧩 2 parts joined · ⚠️ no seek\n💾 5.9 GB • ⚡ Telegram • BluRay • HEVC\n💬 🇮🇳 Hindi",
      "behaviorHints" => %{
        "filename" => "Inception.2010.2160p.BluRay.x265.mkv",
        "videoSize" => 6_384_682_160
      }
    },
    %{
      "url" => "https://stream1.pencarimovie.com/api/download/two/Inception.2010.1080p.mp4",
      "name" => "PencariMovie 1080p",
      "description" =>
        "Inception.2010.1080p.BluRay.x264.mp4\n💾 2.8 GB • ⚡ Telegram • BluRay\n💬 English",
      "behaviorHints" => %{"filename" => "Inception.2010.1080p.BluRay.x264.mp4"},
      "subtitles" => [%{"url" => "https://x/s.vtt", "lang" => "eng"}]
    },
    %{
      "url" => "https://stream1.pencarimovie.com/api/download/one/Inception.2010.2160p.mkv",
      "name" => "dupe",
      "description" => "again"
    }
  ]

  test "parse drops notes without a url and duplicates, and keeps playable files" do
    streams = Pencari.parse(@streams)
    assert length(streams) == 2
    assert [%{quality: "4K"}, %{quality: "1080P"}] = streams
  end

  test "parse reads the file name, size, codec, language and seek warning" do
    [hdr, h264] = Pencari.parse(@streams)

    assert %{
             name: "Inception.2010.2160p.BluRay.x265.mkv",
             provider: "PencariMovie 4K",
             quality: "4K",
             size: "5.9 GB",
             language: "🇮🇳 Hindi",
             codec: :hevc,
             kind: :file,
             no_seek: true,
             parts: 2,
             size_bytes: 6_384_682_160
           } = hdr

    assert %{codec: :h264, no_seek: false, language: "English", parts: nil} = h264
    assert h264.subtitles == [%{url: "https://x/s.vtt", lang: "eng"}]
    assert h264.provider == "PencariMovie 1080p"
  end

  test "parse leaves an address that is not https out" do
    assert Pencari.parse([%{"url" => "http://example.com/a.mkv"}]) == []
  end

  describe "best/3" do
    defp st(attrs),
      do:
        Map.merge(
          %{
            id: "x",
            name: "a.mkv",
            provider: "PencariMovie",
            quality: "1080P",
            language: "",
            size: "2 GB",
            codec: :h264,
            no_seek: false,
            url: "https://x/a.mkv",
            kind: :file
          },
          attrs
        )

    test "prefers a picture up to 1080p over 4K" do
      streams = [st(%{id: "4k", quality: "4K"}), st(%{id: "1080"})]
      assert Pencari.best(streams).id == "1080"
    end

    test "leaves out HEVC unless the browser decodes it, and anything tried" do
      streams = [
        st(%{id: "hevc", codec: :hevc, url: "https://x/b.mkv"}),
        st(%{id: "h264", url: "https://x/c.mkv"})
      ]

      assert Pencari.best(streams).id == "h264"
      # A browser that decodes HEVC may have it, but H.264 still costs it less.
      assert Pencari.best(streams, %{hevc: true}).id == "h264"
      assert Pencari.best([st(%{id: "only", codec: :hevc})], %{hevc: true}).id == "only"
      assert Pencari.best([st(%{id: "only", codec: :hevc})]) == nil
      assert Pencari.best(streams, %{hevc: true}, ["h264"]).id == "hevc"
    end

    test "English audio beats another language" do
      streams = [
        st(%{id: "hi", language: "Hindi", url: "https://x/d.mkv"}),
        st(%{id: "en", language: "English", url: "https://x/e.mkv"})
      ]

      assert Pencari.best(streams).id == "en"
    end
  end

  test "group puts the sharpest group first" do
    groups = @streams |> Pencari.parse() |> Pencari.group()
    assert [{"PencariMovie 4K", _}, {"PencariMovie 1080p", _}] = groups
  end

  test "human_size says GB for a big file and MB for a small one" do
    assert Pencari.human_size(6_384_682_160) == "5.9 GB"
    assert Pencari.human_size(500_000_000) == "477 MB"
    assert Pencari.human_size(nil) == ""
  end

  test "with no link anywhere the collection is not configured and says so" do
    # The site's link is application env, which three async test modules set and restore around
    # their own tests; two of them overlapping restore each other's value and leave the example
    # link behind, and this test — run after them — found the collection configured (one failure
    # in three or four runs). It says what it needs itself.
    prior = Application.get_env(:roki, :pencari_url)
    Application.delete_env(:roki, :pencari_url)

    on_exit(fn ->
      if prior,
        do: Application.put_env(:roki, :pencari_url, prior),
        else: Application.delete_env(:roki, :pencari_url)
    end)

    refute Pencari.configured?(Ecto.UUID.generate())
    assert {:error, :not_configured} = Pencari.streams(nil, "tt0133093")
    assert {:error, :no_imdb_id} = Pencari.streams(nil, nil)
  end

  test "the site's own link makes the collection available" do
    prior = Application.get_env(:roki, :pencari_url)
    Application.put_env(:roki, :pencari_url, "https://stream1.example.com/abc/manifest.json")
    on_exit(fn -> Application.put_env(:roki, :pencari_url, prior) end)

    assert Pencari.configured?(Ecto.UUID.generate())
    assert Pencari.site_base() == "https://stream1.example.com/abc"
  end

  test "an addon link must be an https manifest address" do
    user = %{custom_fields: %{}, uuid: Ecto.UUID.generate()}

    for bad <- ["", "http://example.com/a/manifest.json", "https://example.com/a/other.json"] do
      assert {:error, text} = Pencari.save_url(user, bad)
      assert is_binary(text)
    end
  end
end
