import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Literal, Optional

from pydantic import BaseModel, Field, field_validator


def validate_customer_id(customer_id: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", customer_id) or ".." in customer_id or customer_id == ".":
        raise ValueError("Invalid customer ID")
    return customer_id


def customer_model_dir(model_dir: Path, customer_id: str) -> Path:
    root = model_dir.resolve()
    expected = root / validate_customer_id(customer_id)
    resolved = expected.resolve()
    if not resolved.is_relative_to(root) or resolved != expected:
        raise ValueError("Invalid customer model directory")
    return resolved


class AggregatedAttackData(BaseModel):
    customerId: str
    attackMac: str
    attackIp: str = ""
    mostAccessedHoneypotIp: str = ""
    attackCount: int
    uniqueIps: int
    uniquePorts: int
    uniqueDevices: int = 1
    mixedPortWeight: float = 1.0
    netWeight: float = 1.0
    intelScore: int = 0
    intelWeight: float = 1.0
    eventTimeSpan: int = 0
    burstIntensity: float = 0.0
    timeDistributionWeight: float = 1.0
    tier: int
    windowType: str = "TUMBLING"
    windowStart: str = ""
    windowEnd: str = ""
    timestamp: str = ""
    threatScore: float = 0.0
    threatLevel: str = "INFO"
    schemaVersion: str = "1.0"

    _safe_customer_id = field_validator("customerId")(validate_customer_id)

    @field_validator("windowStart", "windowEnd", "timestamp", mode="before")
    @classmethod
    def coerce_to_str(cls, value):
        """Flink may send timestamps as float/int — coerce to string."""
        if isinstance(value, (int, float)):
            return str(value)
        return value

    @field_validator("tier")
    @classmethod
    def validate_tier(cls, value: int) -> int:
        if value not in (1, 2, 3):
            raise ValueError("tier must be 1, 2, or 3")
        return value


class MlDetectionResult(BaseModel):
    customerId: str
    attackMac: str
    attackIp: str
    tier: int
    windowStart: str
    windowEnd: str
    mlScore: float
    mlWeight: float
    mlConfidence: float
    anomalyType: str
    reconstructionError: float
    threshold: float
    modelVersion: str
    sequenceLength: int = 0
    temporalScore: float = 0.0
    ensembleMethod: str = "autoencoder_only"
    ensembleAlpha: float = 0.6
    challengerScore: Optional[float] = None
    challengerWeight: Optional[float] = None
    challengerVersion: Optional[str] = None
    timestamp: str = Field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat()
    )
    schemaVersion: str = "1.0"


class HealthResponse(BaseModel):
    status: str
    modelLoaded: bool
    modelsAvailable: Dict[str, bool]
    kafkaConnected: bool


class ModelInfo(BaseModel):
    tier: Literal[1, 2, 3]
    available: bool
    threshold: float
    modelPath: str
    bigruAvailable: bool = False
    bigruModelPath: str = ""
    optimalAlpha: float = 0.6


class ReloadResponse(BaseModel):
    status: str
    reloadCount: int = 0
    modelsLoaded: Optional[Dict[str, bool]] = None
    error: Optional[str] = None


class ShadowComparisonStats(BaseModel):
    totalComparisons: int = 0
    meanChampionScore: float = 0.0
    meanChallengerScore: float = 0.0
    meanScoreDelta: float = 0.0
    meanAbsScoreDelta: float = 0.0
    meanChampionWeight: float = 0.0
    meanChallengerWeight: float = 0.0
    challengerBetterCount: int = 0
    challengerBetterPct: float = 0.0
    championModelVersion: str = ""
    challengerModelVersion: str = ""
    perTier: Dict[str, object] = Field(default_factory=dict)


class TrainRequest(BaseModel):
    tiers: List[int] = Field(default=[1, 2, 3])
    aeEpochs: int = Field(default=100, ge=1, le=1000)
    bigruEpochs: int = Field(default=50, ge=1, le=500)
    customerId: Optional[str] = None

    @field_validator("customerId")
    @classmethod
    def _safe_customer_id(cls, value: str | None) -> str | None:
        return validate_customer_id(value) if value not in (None, "") else None


class TrainingStatusResponse(BaseModel):
    training: bool = False
    tiers: List[int] = Field(default_factory=list)
    startedAt: Optional[str] = None
    completedAt: Optional[str] = None
    elapsedSeconds: Optional[float] = None
    results: Optional[Dict[int, Dict[str, object]]] = None
    error: Optional[str] = None
    currentTier: Optional[int] = None
    completedTiers: int = 0
