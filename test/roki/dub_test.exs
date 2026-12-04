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

  test "names that say a dub, dual or multi audio, or the language" do
    for name <- [
          "Overgeared S01E06 1080p WEB H264 Dual Audio",
          "[Group] Overgeared (Dub) - 06 [1080p]",
          "Overgeared.S01E06.1080p.CR.WEB-DL.DUAL.AAC2.0.H.264",
          "Overgeared S01E06 English Dubbed 720p",
          "Overgeared S01E06 MULTi 1080p"
        ],
        do: assert(Resolver.dub_named?(name, "en"), name)

    for name <- [
          "Overgeared S01E06 1080p WEB H264-SUGOI",
          "[SubsPlease] Overgeared - 06 (1080p)",
          # a word inside another is not the tag
          "Overgeared S01E06 Dublin 1080p"
        ],
        do: refute(Resolver.dub_named?(name, "en"), name)

    assert Resolver.dub_named?("Overgeared S01E06 1080p RUS", "ru") == false
    assert Resolver.dub_named?("Overgeared S01E06 1080p ru", "ru")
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

  test "the notice names the language" do
    assert Resolver.dub_missing_text("en") =~ "No English dub found"
  end
end
