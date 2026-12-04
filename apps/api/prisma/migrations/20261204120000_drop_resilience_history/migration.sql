-- Historique des analyses de résilience : 1 492 lignes (112 titres) écrites du 16 au 22/07/2026,
-- plus aucun code ne lit ni n'écrit cette table depuis. Elle pesait 39 Mo sur le 1 Go du plan
-- Neon Free (04/12/2026). Seule l'analyse courante (ResilienceAnalysis / ResilienceStarScore) sert.
DROP TABLE IF EXISTS "ResilienceAnalysisHistory";
