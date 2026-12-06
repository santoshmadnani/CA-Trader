import unittest

from backend.services import alerts, events, telegram_service


def qualifying_plan():
    return {
        "available": True,
        "decision": "BUY",
        "horizon": "intraday",
        "score": 72.0,
        "gate": 35.0,
        "expired": False,
        "edge": {"grade": "BACKTEST_EDGE", "label": "Backtest edge"},
        "higher_timeframes": [{"timeframe": "15m", "bias": 1}, {"timeframe": "60m", "bias": 1}],
        "track_record": {
            "filled": 120,
            "t1_hit_rate": 66.0,
            "expectancy_r": 0.28,
            "expectancy_r_net": 0.18,
            "context": {},
        },
        "context": {"tod": "morning", "vol": "normal"},
        "option": {
            "symbol": "NIFTY 25800 CE",
            "ltp": 142.5,
            "entry_low": 145.0,
            "entry_high": 151.0,
            "stop_loss": 126.0,
            "target_1": 165.0,
            "target_2": 184.0,
        },
    }


class TradeAlertTests(unittest.TestCase):
    def test_high_conviction_options_plan_passes(self):
        cfg = dict(alerts.DEFAULTS)
        ok, reasons = alerts.qualifies(qualifying_plan(), cfg)
        self.assertTrue(ok, reasons)

    def test_options_plan_without_verified_contract_is_blocked(self):
        plan = qualifying_plan()
        plan["option"] = None
        ok, reasons = alerts.qualifies(plan, dict(alerts.DEFAULTS))
        self.assertFalse(ok)
        self.assertIn("verified Upstox option contract", reasons[0])

    def test_losing_horizon_is_blocked(self):
        plan = qualifying_plan()
        plan["edge"] = {"grade": "NEGATIVE", "why": "negative net expectancy"}
        ok, reasons = alerts.qualifies(plan, dict(alerts.DEFAULTS))
        self.assertFalse(ok)
        self.assertIn("NEGATIVE", reasons[0])

    def test_telegram_call_card_contains_option_premium_and_score(self):
        data = {
            "symbol": "NIFTY",
            "side": "BUY",
            "label": "Intraday",
            "score": 72.0,
            "gate": 35.0,
            "entry_low": 25790.0,
            "entry_high": 25810.0,
            "stop_loss": 25740.0,
            "target_1": 25860.0,
            "target_2": 25900.0,
            "option": qualifying_plan()["option"],
            "factor_rows": [{"name": "Trend", "score": 80, "weight_pct": 24, "contribution": 19.2}],
            "reasons": ["15m and 60m trend agree"],
        }
        title, body = events.build("call_new", data)
        self.assertIn("BUY CALL", title)
        self.assertIn("NIFTY 25800 CE", body)
        self.assertIn("142.50", body)
        self.assertIn("72.0", body)
        self.assertIn("Factor breakdown", body)

    def test_legacy_watchlist_card_never_invents_prices_or_option_levels(self):
        message, _ = telegram_service.format_consolidated_watchlist_recommendation(
            lambda sql, params, fetch: [],
            lambda symbol: {},
            user_id=1,
        )
        self.assertIn("unavailable from Upstox", message)
        self.assertIn("no fallback price used", message)
        self.assertNotIn("BANKNIFTY 51240", message)
        self.assertNotIn("Indicative premium entry", message)

    def test_summary_renderer_returns_png(self):
        data = {
            "root": "NIFTY",
            "timestamp": "2026-12-07T09:30:00+05:30",
            "market_open": True,
            "plans": [{
                **qualifying_plan(),
                "label": "Intraday",
                "timeframe": "5m",
                "entry_low": 25790.0,
                "entry_high": 25810.0,
                "stop_loss": 25740.0,
                "target_1": 25860.0,
                "target_2": 25900.0,
                "valid_until": "2026-12-07T11:00:00+05:30",
                "factor_rows": [{"name": "Trend", "score": 80, "weight_pct": 24}],
            }],
        }
        png = events.render_trade_summary_image(data)
        self.assertIsNotNone(png)
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))


if __name__ == "__main__":
    unittest.main()
