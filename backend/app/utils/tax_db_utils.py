from app.db.connection import get_db_session
from app.db.model.model import GlobalTaxRules, TaxSettings
from app.utils.tax_calculator import GermanTaxCalculator


def get_tax_rules(year: int = 2025) -> dict:
    """Get tax rules from database"""
    with get_db_session() as session:
        rules = session.query(GlobalTaxRules).filter(GlobalTaxRules.year == year).first()
        if not rules:
            # Default 2025 values
            return {
                "basic_allowance": 10908,
                "solidarity_surcharge_threshold": 17584,
                "solidarity_surcharge_rate": 0.0055,
                "church_tax_rate": 0.09,
                "pension_insurance_rate": 0.093,
                "unemployment_insurance_rate": 0.012,
                "health_insurance_ceiling": 59850,
                "pension_insurance_ceiling": 87600,
            }
        return {
            "basic_allowance": rules.basic_tax_free_allowance,
            "solidarity_surcharge_threshold": rules.soli_exemption_limit_single,
            "solidarity_surcharge_rate": rules.soli_rate,
            "church_tax_rate": rules.church_tax_rate if hasattr(rules, 'church_tax_rate') else 0.09,
            "pension_insurance_rate": rules.rv_rate,
            "unemployment_insurance_rate": rules.av_rate,
            "health_insurance_ceiling": rules.kv_pv_contribution_ceiling,
            "pension_insurance_ceiling": rules.rv_av_contribution_ceiling,
        }


def calculate_user_taxes(user_id: int, gross_income: float) -> dict:
    """Calculate taxes for a user based on their settings"""
    with get_db_session() as session:
        tax_settings = session.query(TaxSettings).filter(TaxSettings.user_id == user_id).first()

        tax_class = "1"  # Default
        has_church_tax = False

        if tax_settings:
            # Get tax class code from relationship
            if tax_settings.tax_class:
                tax_class = tax_settings.tax_class.code
            else:
                tax_class = "1"
            has_church_tax = tax_settings.is_in_church or False

        tax_rules = get_tax_rules()
        calculator = GermanTaxCalculator(tax_rules)

        return calculator.calculate_net_income(gross_income, tax_class, has_church_tax)

