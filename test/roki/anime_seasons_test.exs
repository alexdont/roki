defmodule Roki.AnimeSeasonsTest do
  use ExUnit.Case, async: true

  alias Roki.AnimeAiring
  alias Roki.Watch
  alias Roki.Watch.Resolver

  # Cyberpunk: Edgerunners 2 (2026-11-29): TMDB season 2 and MAL 61990 number alike, and
  # what played for S2E3 was season 1's batch.
  describe "a later anime season's releases" do
    @title %{search: %{accept: ["Cyberpunk: Edgerunners", "Cyberpunk: Edgerunners 2"]}}
    @entry "Cyberpunk: Edgerunners 2"

    defp ok?(name, season \\ 2, entry \\ @entry),
      do: Watch.anime_release_ok?(%{name: name}, @title, season, entry)

    test "keep what says it is this season, in any of the ways releases say it" do
      for name <- [
            "[Judas] Cyberpunk Edgerunners (Season 2) [1080p] (Batch)",
            "[DKB] Cyberpunk Edgerunners - (Season 02) [1080p][Batch]",
            "Киберпанк: Бегущие по краю / Cyberpunk: Edgerunners [S01-02] (2022-2026) | LostFilm",
            "[Erai-raws] Cyberpunk: Edgerunners 2 - 01 ~ 10 [1080p][BATCH]",
            "[Nekomoe kissaten][Cyberpunk Edgerunners 2][03][1080p].mp4",
            "Cyberpunk Edgerunners S02E03 1080p WEB"
          ],
          do: assert(ok?(name), name)
    end

    test "drop the first season's releases, named or not, and other shows" do
      for name <- [
            "[Cunnysseur] Cyberpunk Edgerunners [Dual-Audio][WEB 1080p HEVC E-AC-3]",
            "[Judas] Cyberpunk Edgerunners (Season 1) [1080p] (Batch)",
            "Cyberpunk.Edgerunners.S01.1080p.BluRay.x265-YURASUKA",
            "[VCB-Studio] Cyberpunk Edgerunners 1080p HEVC BDRip [S1 Fin]",
            "[LostYears] Demon Lord 2099 - S01E03 | Ken to Maou no Cyberpunk"
          ],
          do: refute(ok?(name), name)
    end

    test "the first season keeps its plain releases and drops the second's" do
      assert ok?("[SubsPlease] Cyberpunk Edgerunners - 03 (1080p)", 1, "Cyberpunk: Edgerunners")
      refute ok?("[Judas] Cyberpunk Edgerunners (Season 2) (Batch)", 1, "Cyberpunk: Edgerunners")
    end

    test "a season in cours (TMDB one season, MAL several) is not judged by season" do
      assert ok?("[Judas] Cyberpunk Edgerunners (Season 2) (Batch)", 1, nil)
    end

    test "Torrentio's answers name the title by id" do
      assert Watch.anime_release_ok?(
               %{name: "[Mira] Season 2 - (WEB 1080p)", provider: "Torrentio/NyaaSi"},
               @title,
               2,
               @entry
             )
    end
  end

  describe "the file laev is asked to confirm" do
    test "a later season numbered as MAL numbers it wants that season's file" do
      ctx = Resolver.laev_ctx(%{anime: true, season: 2, episode: 3, tmdb_episode: 3})
      refute Laev.Episodes.wrong_numbering?("Cyberpunk Edgerunners S02E03.mkv", ctx)
      assert Laev.Episodes.wrong_numbering?("Cyberpunk Edgerunners S01E03.mkv", ctx)
      refute Laev.Episodes.wrong_numbering?("[Judas] Cyberpunk Edgerunners - 03.mkv", ctx)
    end

    test "a first season, and a later cour inside one TMDB season, are left as laev has them" do
      for ctx <- [
            %{anime: true, season: 1, episode: 3, tmdb_episode: 3},
            %{anime: true, season: 1, episode: 3, tmdb_episode: 15}
          ],
          do: assert(Resolver.laev_ctx(ctx) == ctx)
    end
  end

  # Overgeared (2026-11-29): TMDB put episode 10 on 12-04, AniList (the broadcast) on 11-29.
  describe "AniList's air dates over TMDB's" do
    defp ep(n, date), do: %{number: n, air_date: date, aired?: date <= "2026-11-30"}

    test "an episode TMDB dates late is out on the day it aired" do
      eps = [ep(9, "2026-11-27"), ep(10, "2026-12-04"), ep(11, "2026-12-11")]

      lookup = fn 64_340 ->
        {:ok,
         %{
           status: "RELEASING",
           dates: %{9 => ~D[2026-11-22], 10 => ~D[2026-11-29], 11 => ~D[2026-12-06]}
         }}
      end

      [e9, e10, e11] = AnimeAiring.overlay(eps, [{64_340, 12}], ~D[2026-11-30], lookup)
      assert e9.aired? and e9.air_date == "2026-11-22"
      assert e10.aired? and e10.air_date == "2026-11-29"
      refute e11.aired?
    end

    test "a second entry's episodes follow the first's in TMDB's numbering" do
      eps = [ep(13, nil), ep(14, nil)]

      lookup = fn
        1 -> {:ok, %{status: "FINISHED", dates: %{}}}
        2 -> {:ok, %{status: "RELEASING", dates: %{1 => ~D[2026-11-01], 2 => ~D[2026-12-20]}}}
      end

      [a, b] = AnimeAiring.overlay(eps, [{1, 12}, {2, 12}], ~D[2026-11-30], lookup)
      assert a.aired? and a.air_date == "2026-11-01"
      refute b.aired?
    end

    test "AniList not answering leaves TMDB's dates" do
      eps = [ep(10, "2026-12-04")]

      assert AnimeAiring.overlay(eps, [{64_340, 12}], ~D[2026-11-30], fn _ ->
               {:error, :anilist}
             end) == eps
    end
  end
end
