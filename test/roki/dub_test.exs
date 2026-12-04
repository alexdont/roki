defmodule Roki.DubTest do
  # An anime wanted dubbed (`anime_audio` on the account's language): which releases look dubbed,
  # and when the dub is wanted at all.
  use ExUnit.Case, async: false

  alias Roki.Watch.Resolver

  setup do
    dir = Path.join(System.tmp_dir!(), "roki-dub-#{System.unique_integer([:positive])}")
    prior = Application.get_env(:roki, :laev_dir)
    Application.put_env(:roki, :laev_dir, dir)

    on_exit(fn ->
      if prior,
        do: Application.put_env(:roki, :laev_dir, prior),
        else: Application.delete_env(:roki, :laev_dir)

      File.rm_rf(dir)
    end)

    uuid = Ecto.UUID.generate()
    File.mkdir_p!(Roki.Laev.dir(uuid))
    %{uuid: uuid}
  end

  defp lang!(uuid, lang),
    do: File.write!(Path.join(Roki.Laev.dir(uuid), "config"), "LAEV_LANG=#{lang}\n")

  test "laev ranks an anime's dub above the untagged original (the order roki relies on)", %{
    uuid: uuid
  } do
    lang!(uuid, "en")

    names = [
      "Overgeared S01E06 1080p WEB H264-SUGOI",
      "[Yameii] Overgeared - S01E06 [English Dub] [CR WEB-DL 1080p H264 AAC]",
      "[AnoZu] Overgeared S01E06 1080p CR WEB-DL Dual-Audio DDP 2.0 H.264"
    ]

    sources =
      for {n, i} <- Enum.with_index(names),
          do: Laev.Sources.account_source(%{name: n, hash: "h#{i}", size: 1_000_000_000})

    ranked = Roki.Laev.run(uuid, fn -> Laev.Sources.rank(sources, anime: true) end)
    assert List.last(ranked).name =~ "SUGOI"
    assert hd(ranked).name =~ "English Dub"
  end

  test "the dub is wanted for anime on the account's language, not for the original or a film", %{
    uuid: uuid
  } do
    lang!(uuid, "en")
    assert Roki.Laev.dub_wanted(uuid, %{anime?: true}) == "en"
    assert Roki.Laev.dub_wanted(uuid, %{anime?: false}) == nil

    Roki.Laev.put_web_setting(uuid, "anime_audio", "original")
    assert Roki.Laev.dub_wanted(uuid, %{anime?: true}) == nil
  end

  test "an account whose language is Japanese wants no dub", %{uuid: uuid} do
    lang!(uuid, "ja")
    assert Roki.Laev.dub_wanted(uuid, %{anime?: true}) == nil
  end

  test "a study session's languages win", %{uuid: uuid} do
    lang!(uuid, "en")
    Roki.Study.bind(%{lang: "ko"})
    on_exit(fn -> Roki.Study.bind(%{}) end)
    assert Roki.Laev.dub_wanted(uuid, %{anime?: true}) == nil
  end

  test "a tracker that failed is said as that, not as a missing title (laev 0.1.58)" do
    assert Resolver.failure({:nyaa, 504}) =~
             "Nyaa, one of the sites that list releases, didn't answer (504)"

    assert Resolver.failure(%Req.TransportError{reason: :timeout}) =~ "did not answer in time"
  end

  test "the notice names the language" do
    assert Resolver.dub_missing_text("en") =~ "No English dub found"
  end
end
