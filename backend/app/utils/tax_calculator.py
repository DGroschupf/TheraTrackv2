"""
German Tax Calculator for 2025
Implements income tax, solidarity surcharge, church tax, and social insurance calculations
"""


class GermanTaxCalculator:
    """Calculate German taxes and social insurance contributions"""

    def __init__(self, tax_rules: dict):
        self.basic_allowance = tax_rules.get("basic_allowance", tax_rules.get("basic_tax_free_allowance", 10908))
        self.solidarity_threshold = tax_rules.get("solidarity_surcharge_threshold", tax_rules.get("soli_exemption_limit_single", 17584))
        self.solidarity_rate = tax_rules.get("solidarity_surcharge_rate", tax_rules.get("soli_rate", 0.0055))
        self.church_tax_rate = tax_rules.get("church_tax_rate", 0.09)
        self.pension_rate = tax_rules.get("pension_insurance_rate", tax_rules.get("rv_rate", 0.093))
        self.unemployment_rate = tax_rules.get("unemployment_insurance_rate", tax_rules.get("av_rate", 0.012))
        self.health_ceiling = tax_rules.get("health_insurance_ceiling", tax_rules.get("kv_pv_contribution_ceiling", 59850))
        self.pension_ceiling = tax_rules.get("pension_insurance_ceiling", tax_rules.get("rv_av_contribution_ceiling", 87600))

    def calculate_income_tax(self, gross_income: float, tax_class: str) -> float:
        """Calculate income tax based on 2025 German tax brackets"""
        # Simplified progressive tax calculation
        # In production, use official tax tables

        taxable_income = max(0, gross_income - self.basic_allowance)

        if taxable_income <= 0:
            return 0

        # Progressive tax brackets (simplified)
        if taxable_income <= 11604:
            tax = taxable_income * 0.14
        elif taxable_income <= 19259:
            tax = 1624.56 + (taxable_income - 11604) * 0.2397
        elif taxable_income <= 27725:
            tax = 3399.24 + (taxable_income - 19259) * 0.3732
        elif taxable_income <= 58596:
            tax = 6556.18 + (taxable_income - 27725) * 0.42
        elif taxable_income <= 277825:
            tax = 18823.95 + (taxable_income - 58596) * 0.45
        else:
            tax = 196683.60 + (taxable_income - 277825) * 0.45

        # Tax class adjustments (simplified)
        if tax_class in ["3", "5"]:
            # Married couples - simplified adjustment
            tax = tax * 0.9

        return round(tax, 2)

    def calculate_solidarity_surcharge(self, income_tax: float) -> float:
        """Calculate solidarity surcharge"""
        if income_tax <= self.solidarity_threshold:
            return 0
        return round(income_tax * self.solidarity_rate, 2)

    def calculate_church_tax(self, income_tax: float, has_church_tax: bool) -> float:
        """Calculate church tax"""
        if not has_church_tax:
            return 0
        return round(income_tax * self.church_tax_rate, 2)

    def calculate_social_insurance(self, gross_income: float) -> dict:
        """Calculate social insurance contributions"""
        # Health insurance (capped)
        health_base = min(gross_income, self.health_ceiling)
        health_contribution = health_base * 0.146  # 14.6% split between employer/employee
        health_employee = health_contribution / 2

        # Pension insurance (capped)
        pension_base = min(gross_income, self.pension_ceiling)
        pension_contribution = pension_base * self.pension_rate
        pension_employee = pension_contribution / 2

        # Unemployment insurance (capped)
        unemployment_base = min(gross_income, self.pension_ceiling)
        unemployment_contribution = unemployment_base * self.unemployment_rate
        unemployment_employee = unemployment_contribution / 2

        return {
            "health": round(health_employee, 2),
            "pension": round(pension_employee, 2),
            "unemployment": round(unemployment_employee, 2),
            "total": round(health_employee + pension_employee + unemployment_employee, 2)
        }

    def calculate_net_income(self, gross_income: float, tax_class: str, has_church_tax: bool) -> dict:
        """Calculate complete tax breakdown and net income"""
        income_tax = self.calculate_income_tax(gross_income, tax_class)
        solidarity = self.calculate_solidarity_surcharge(income_tax)
        church_tax = self.calculate_church_tax(income_tax, has_church_tax)
        social_insurance = self.calculate_social_insurance(gross_income)

        total_taxes = income_tax + solidarity + church_tax + social_insurance["total"]
        net_income = gross_income - total_taxes

        return {
            "gross_income": round(gross_income, 2),
            "income_tax": income_tax,
            "solidarity_surcharge": solidarity,
            "church_tax": church_tax,
            "social_insurance": social_insurance,
            "total_taxes": round(total_taxes, 2),
            "net_income": round(net_income, 2),
            "tax_rate": round((total_taxes / gross_income * 100) if gross_income > 0 else 0, 2)
        }

