"""Simple Sites view counts (sites.count_view / flush_views): every open of a page and
follow of a short link adds to the total and to the day on the list calendar.
The account feature gate controls the total and the year of history."""

import contextlib
from datetime import timedelta

import pytest

from backend import db, lists, sites
from backend.common import NotFoundError, ValidationError
from backend.tests.conftest import confirm_list
from backend.tests.test_sites import ON_SITES, acct, page, path_of, served  # noqa: F401 (fixtures)


@pytest.fixture(autouse=True)
def fresh_counter():
    sites._views.clear()
    yield
    sites._views.clear()


def _views(site_id):
    return db.get_db().execute("SELECT views FROM sites WHERE id = ?", (site_id,)).fetchone()[0]


def test_opens_and_follows_are_counted_but_not_heads_or_misses(acct, client, freeze):
    freeze("2026-11-10T12:00:00")
    confirm_list(acct["id"])  # short links need a confirmed email
    shown = page(acct["id"])
    link = sites.shorten(acct["id"], "https://example.com/somewhere")
    assert client.get(path_of(shown), headers=ON_SITES).status_code == 200
    assert client.get(path_of(shown), headers=ON_SITES).status_code == 200
    assert client.get(path_of(link), headers=ON_SITES, follow_redirects=False).status_code == 302
    assert client.head(path_of(shown), headers=ON_SITES).status_code == 200
    assert client.get("/AAAAAAAAAA", headers=ON_SITES).status_code == 404
    assert sites.flush_views() == 3
    assert (_views(shown["id"]), _views(link["id"])) == (2, 1)
    assert sites.views_by_day(acct["id"], shown["id"])["by_day"][-1]["views"] == 2
    assert sites.views_by_day(acct["id"], link["id"])["by_day"][-1]["views"] == 1
    assert sites.flush_views() == 0  # nothing new


def test_a_failed_write_keeps_its_counts_for_the_next_minute(acct, monkeypatch):
    shown = page(acct["id"])
    sites.count_view(shown["id"])
    real = db.transaction

    @contextlib.contextmanager
    def broken(**_):
        raise RuntimeError("disk full")
        yield  # pragma: no cover

    monkeypatch.setattr(db, "transaction", broken)
    with pytest.raises(RuntimeError):
        sites.flush_views()
    monkeypatch.setattr(db, "transaction", real)
    assert sites.flush_views() == 1 and _views(shown["id"]) == 1


def test_views_counted_during_a_write_are_not_lost(acct, monkeypatch):
    shown = page(acct["id"])
    sites.count_view(shown["id"])
    real = db.transaction

    @contextlib.contextmanager
    def busy(**kwargs):
        sites.count_view(shown["id"])  # a visitor opens the page mid-write
        with real(**kwargs) as conn:
            yield conn

    monkeypatch.setattr(db, "transaction", busy)
    sites.flush_views()
    monkeypatch.setattr(db, "transaction", real)
    assert _views(shown["id"]) == 1 and sites.flush_views() == 1 and _views(shown["id"]) == 2


def test_a_self_hosted_server_shows_views_without_a_level(acct, monkeypatch):
    monkeypatch.setenv("OPEN_SIGNUP", "false")
    made = page(acct["id"])
    assert made["views"] == 0
    sites.count_view(made["id"])
    sites.flush_views()
    year = sites.views_by_day(acct["id"], made["id"], 365)
    assert year["ranges"] == [7, 30, 90, 365] and (year["in_range"], year["total"]) == (1, 1)


def _days(site_id):
    rows = db.get_db().execute("SELECT day, views FROM site_views WHERE site_id = ? ORDER BY day", (site_id,))
    return [tuple(r) for r in rows]


def test_each_minute_adds_to_today_on_the_lists_own_calendar(acct, freeze):
    lid = acct["id"]
    lists.set_tz(lid, "Asia/Tokyo")
    site_id = page(lid)["id"]
    freeze("2026-11-10T20:00:00")  # already the 11th in Tokyo
    sites.count_view(site_id)
    sites.count_view(site_id)
    sites.flush_views()
    sites.count_view(site_id)
    sites.flush_views()
    freeze("2026-11-11T16:00:00")
    sites.count_view(site_id)
    sites.flush_views()
    assert _days(site_id) == [("2026-11-11", 3), ("2026-11-12", 1)]
    week = sites.views_by_day(lid, site_id, 7)
    assert [d["day"] for d in week["by_day"]] == [f"2026-11-{d:02}" for d in range(6, 13)]
    assert [d["views"] for d in week["by_day"]] == [0, 0, 0, 0, 0, 3, 1]
    assert (week["days"], week["in_range"], _views(site_id)) == (7, 4, 4)


def test_recent_ranges_for_everyone_and_year_with_confirmed_email(acct, monkeypatch):
    monkeypatch.setenv("FREE_MAX", "true")
    lid = acct["id"]
    made = page(lid)
    assert "views" not in made
    for days in (7, 30, 90):
        result = sites.views_by_day(lid, made["id"], days)
        assert result["ranges"] == [7, 30, 90]
        assert len(result["by_day"]) == days
        assert result["in_range"] == 0 and "total" not in result
    with pytest.raises(ValidationError, match="days is one of"):
        sites.views_by_day(lid, made["id"], 5)
    with pytest.raises(ValidationError, match="confirmed email"):
        sites.views_by_day(lid, made["id"], 365)
    confirm_list(lid)
    year = sites.views_by_day(lid, made["id"], 365)
    assert year["ranges"] == [7, 30, 90, 365]
    assert len(year["by_day"]) == 365 and year["total"] == 0
    assert sites.get_site(lid, made["id"])["views"] == 0


def test_deleting_a_page_deletes_its_days_and_a_late_count_is_dropped(acct):
    lid = acct["id"]
    confirm_list(lid)  # two pages
    made, kept = page(lid), page(lid)
    for site in (made, kept):
        sites.count_view(site["id"])
    sites.flush_views()
    assert len(_days(made["id"])) == 1
    sites.count_view(made["id"])
    sites.count_view(kept["id"])
    sites.delete_site(lid, made["id"])
    assert sites.flush_views() == 2
    assert _days(made["id"]) == [] and _views(kept["id"]) == 2
    assert sites.views_by_day(lid, kept["id"])["in_range"] == 2
    with pytest.raises(NotFoundError):
        sites.views_by_day(lid, made["id"])


def test_prune_only_days_older_than_400_days(acct, freeze, monkeypatch):
    monkeypatch.setenv("OPEN_SIGNUP", "false")  # self-hosted, so the total shows
    site_id = page(acct["id"])["id"]
    now = freeze("2026-11-12T00:00:00")
    for age in (401, 400, 0):
        freeze((now - timedelta(days=age)).isoformat())
        sites.count_view(site_id)
        sites.flush_views()
    assert sites.prune_view_days() == 1
    assert _days(site_id) == [((now.date() - timedelta(days=400)).isoformat(), 1), ("2026-11-12", 1)]
    assert _views(site_id) == 3
    month = sites.views_by_day(acct["id"], site_id)
    assert (month["in_range"], month["total"]) == (1, 3)  # the total outlives pruned days


def test_the_browser_reads_views_by_day(new_list):
    made = new_list()
    c, api = made["client"], made["api"]
    mine = c.post(f"{api}/sites", json={"content": "# Hi", "format": "markdown"}).json()
    url = f"{api}/sites/{mine['id']}/views"
    res = c.get(url)
    assert res.status_code == 200 and res.headers["cache-control"] == "no-store"
    assert res.json()["days"] == 30 and len(res.json()["by_day"]) == 30
    for days in (5, 365):
        refused = c.get(f"{url}?days={days}")
        assert refused.status_code == 400 and refused.headers["cache-control"] == "no-store"
    other = new_list()["client"].get(url)
    assert other.status_code == 404 and other.headers["cache-control"] == "no-store"
